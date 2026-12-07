import { mkdtemp, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createServers } from "../src/servers.mjs";
import { EditState, MAX_OPS } from "../src/state.mjs";

const SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const crop = (min, max) => ({ type: "op", op: { kind: "crop", min, max } });

describe("EditState", () => {
  it("adds crops and undoes the last one", () => {
    const state = new EditState();
    expect(state.apply(crop([0, 0, 0], [1, 1, 1]))).toBe(true);
    expect(state.apply(crop([-1, -1, -1], [2, 2, 2]))).toBe(true);
    expect(state.apply({ type: "undo" })).toBe(true);
    expect(state.boxes()).toEqual([{ min: [0, 0, 0], max: [1, 1, 1] }]);
    expect(state.revision).toBe(3);
  });

  it("ignores undo on an empty history", () => {
    expect(new EditState().apply({ type: "undo" })).toBe(false);
  });

  it.each([
    [{ kind: "crop", min: [0, 0, 0], max: [0, 1, 1] }],
    [{ kind: "crop", min: [0, 0], max: [1, 1] }],
    [{ kind: "crop", min: [0, 0, 0], max: [1, 1, Infinity] }],
    [{ kind: "sphere", min: [0, 0, 0], max: [1, 1, 1] }],
  ])("rejects invalid crops %j", (op) => {
    expect(() => new EditState().apply({ type: "op", op })).toThrow();
  });

  it("limits the number of operations", () => {
    const state = new EditState(
      Array.from({ length: MAX_OPS }, () => ({ kind: "crop", min: [0, 0, 0], max: [1, 1, 1] })),
    );
    expect(() => state.apply(crop([0, 0, 0], [1, 1, 1]))).toThrow(/at most/);
  });
});

describe("servers", () => {
  let servers, storage, transforms, appUrl, hookUrl;

  beforeEach(async () => {
    const workDir = await mkdtemp(join(tmpdir(), "session-"));
    transforms = [];
    storage = {
      saved: [],
      loadOps: async () => [{ kind: "crop", min: [0, 0, 0], max: [9, 9, 9] }],
      saveOps: async (sceneId, ops) => storage.saved.push([sceneId, structuredClone(ops)]),
      downloadPly: (key, path) => writeFile(path, "ply"),
      uploadEdited: async (sceneId) => `scenes/${sceneId}/output/edited.sog`,
    };
    servers = createServers({
      createStorage: () => storage,
      splatTransform: async (args) => transforms.push(args),
      workDir,
    });
    servers.app.listen(0);
    servers.hooks.listen(0);
    await Promise.all([once(servers.app, "listening"), once(servers.hooks, "listening")]);
    appUrl = `ws://localhost:${servers.app.address().port}`;
    hookUrl = `http://localhost:${servers.hooks.address().port}/aws/lambda-microvms/runtime/v1`;
  });

  afterEach(() => {
    servers.sockets.clients.forEach((socket) => socket.terminate());
    servers.app.close();
    servers.hooks.close();
  });

  const hook = (name, body) => fetch(`${hookUrl}/${name}`, { method: "POST", body: JSON.stringify(body ?? {}) });
  const runHook = () =>
    hook("run", { microvmId: "mvm-1", runHookPayload: JSON.stringify({ sceneId: SCENE, plyKey: "scene.ply" }) });

  async function connect() {
    const socket = new WebSocket(appUrl);
    const messages = [];
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    return { socket, messages };
  }

  const waitFor = async (predicate) => {
    for (let i = 0; i < 100 && !predicate(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(predicate()).toBe(true);
  };

  it("answers the image build hooks", async () => {
    expect((await hook("ready")).status).toBe(200);
    expect((await hook("validate")).status).toBe(200);
    expect((await hook("unknown")).status).toBe(404);
  });

  it("shares edits between participants and saves the cropped scene", async () => {
    expect((await runHook()).status).toBe(200);
    const alice = await connect();
    const bob = await connect();
    await waitFor(() => bob.messages.some((m) => m.type === "state" && m.participants === 2));
    expect(bob.messages.at(-1).ops).toHaveLength(1); // 前回のセッションの操作を引き継ぐ

    alice.socket.send(JSON.stringify(crop([-1, -2, -3], [1, 2, 3])));
    await waitFor(() => bob.messages.at(-1)?.ops?.length === 2);

    bob.socket.send(JSON.stringify({ type: "save" }));
    await waitFor(() => bob.messages.at(-1)?.type === "saved");
    expect(bob.messages.at(-1).editedSogKey).toBe(`scenes/${SCENE}/output/edited.sog`);
    expect(transforms[0]).toContain("--filter-box=-1,-2,-3,1,2,3");
    expect(transforms[0].at(-1)).toMatch(/edited\.sog$/);
    expect(storage.saved.at(-1)[1]).toHaveLength(2);
  });

  it("reports invalid messages only to the sender", async () => {
    await runHook();
    const alice = await connect();
    const bob = await connect();
    alice.socket.send("not json");
    await waitFor(() => alice.messages.at(-1)?.type === "error");
    expect(bob.messages.every((m) => m.type !== "error")).toBe(true);
  });

  it("refuses edits before the run hook", async () => {
    const alice = await connect();
    alice.socket.send(JSON.stringify(crop([0, 0, 0], [1, 1, 1])));
    await waitFor(() => alice.messages.at(-1)?.type === "error");
  });

  it("stores the history before suspending", async () => {
    await runHook();
    expect((await hook("suspend")).status).toBe(200);
    expect(storage.saved).toEqual([[SCENE, [{ kind: "crop", min: [0, 0, 0], max: [9, 9, 9] }]]]);
  });
});
