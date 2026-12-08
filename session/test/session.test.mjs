import { createHmac } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createServers } from "../src/servers.mjs";
import { EditState, MAX_OPS } from "../src/state.mjs";
import { verifyTicket } from "../src/ticket.mjs";

const SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const SECRET = "session-secret";
const ALICE = { sub: "alice", email: "alice@example.com" };
const BOB = { sub: "bob", email: "bob@example.com" };
const crop = (min, max) => ({ type: "op", op: { kind: "crop", min, max } });
// APIのsignTicketと同じ形式。
const ticket = (user, { secret = SECRET, exp = Date.now() + 60_000 } = {}) => {
  const body = Buffer.from(JSON.stringify({ ...user, exp })).toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};

describe("EditState", () => {
  it("adds crops and undoes the last one", () => {
    const state = new EditState();
    expect(state.apply(crop([0, 0, 0], [1, 1, 1]), ALICE)).toBe(true);
    expect(state.apply(crop([-1, -1, -1], [2, 2, 2]), ALICE)).toBe(true);
    expect(state.apply({ type: "undo" }, ALICE)).toBe(true);
    expect(state.boxes()).toEqual([{ min: [0, 0, 0], max: [1, 1, 1] }]);
    expect(state.ops[0]).toMatchObject({ by: "alice", email: "alice@example.com" });
    expect(state.revision).toBe(3);
  });

  it("undoes only the participant's own crops, and crops without an owner", () => {
    const state = new EditState([{ kind: "crop", min: [0, 0, 0], max: [9, 9, 9] }]);
    state.apply(crop([0, 0, 0], [1, 1, 1]), ALICE);
    state.apply(crop([0, 0, 0], [2, 2, 2]), BOB);
    state.apply({ type: "undo" }, ALICE);
    expect(state.ops.map((op) => op.by)).toEqual([undefined, "bob"]);
    state.apply({ type: "undo" }, ALICE);
    expect(state.ops.map((op) => op.by)).toEqual(["bob"]);
    expect(state.apply({ type: "undo" }, ALICE)).toBe(false);
  });

  it("ignores undo on an empty history", () => {
    expect(new EditState().apply({ type: "undo" }, ALICE)).toBe(false);
  });

  it.each([
    [{ kind: "crop", min: [0, 0, 0], max: [0, 1, 1] }],
    [{ kind: "crop", min: [0, 0], max: [1, 1] }],
    [{ kind: "crop", min: [0, 0, 0], max: [1, 1, Infinity] }],
    [{ kind: "sphere", min: [0, 0, 0], max: [1, 1, 1] }],
  ])("rejects invalid crops %j", (op) => {
    expect(() => new EditState().apply({ type: "op", op }, ALICE)).toThrow();
  });

  it("limits the number of operations", () => {
    const state = new EditState(
      Array.from({ length: MAX_OPS }, () => ({ kind: "crop", min: [0, 0, 0], max: [1, 1, 1] })),
    );
    expect(() => state.apply(crop([0, 0, 0], [1, 1, 1]), ALICE)).toThrow(/at most/);
  });
});

describe("verifyTicket", () => {
  it("returns the participant of a ticket signed with the secret", () => {
    expect(verifyTicket(ticket(ALICE), SECRET)).toEqual(ALICE);
  });

  it.each([
    ["another secret", ticket(ALICE, { secret: "other" })],
    ["an expired ticket", ticket(ALICE, { exp: Date.now() - 1 })],
    [
      "a changed body",
      `${Buffer.from(JSON.stringify({ ...BOB, exp: Date.now() + 60_000 })).toString("base64url")}.${ticket(ALICE).split(".")[1]}`,
    ],
    ["no ticket", undefined],
  ])("rejects %s", (_name, value) => {
    expect(() => verifyTicket(value, SECRET)).toThrow();
  });
});

describe("servers", () => {
  let servers, storage, transforms, transform, appUrl, hookUrl;

  beforeEach(async () => {
    const workDir = await mkdtemp(join(tmpdir(), "session-"));
    transforms = [];
    transform = async (args) => transforms.push(args);
    storage = {
      saved: [],
      loadOps: async () => [{ kind: "crop", min: [0, 0, 0], max: [9, 9, 9] }],
      saveOps: async (sceneId, ops) => storage.saved.push([sceneId, structuredClone(ops)]),
      downloadPly: (key, path) => writeFile(path, "ply"),
      uploadEdited: async (sceneId) => `scenes/${sceneId}/output/edited.sog`,
    };
    servers = createServers({
      createStorage: () => storage,
      splatTransform: (args) => transform(args),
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
    hook("run", {
      microvmId: "mvm-1",
      runHookPayload: JSON.stringify({ sceneId: SCENE, plyKey: "scene.ply", sessionSecret: SECRET }),
    });

  async function connect(user) {
    const socket = new WebSocket(appUrl);
    const messages = [];
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    if (user) socket.send(JSON.stringify({ type: "join", ticket: ticket(user) }));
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
    const alice = await connect(ALICE);
    await connect(ALICE); // 同じ人の2つめのウィンドウ
    const bob = await connect(BOB);
    await waitFor(() => bob.messages.at(-1)?.participants?.length === 2);
    expect(bob.messages.at(-1).participants).toEqual(["alice@example.com", "bob@example.com"]);
    expect(bob.messages.at(-1).ops).toHaveLength(1); // 前回のセッションの操作を引き継ぐ

    alice.socket.send(JSON.stringify(crop([-1, -2, -3], [1, 2, 3])));
    await waitFor(() => bob.messages.at(-1)?.ops?.length === 2);
    expect(bob.messages.at(-1).ops[1].email).toBe("alice@example.com");

    bob.socket.send(JSON.stringify({ type: "save" }));
    await waitFor(() => alice.messages.at(-1)?.type === "saved");
    expect(alice.messages.at(-1)).toMatchObject({ editedSogKey: `scenes/${SCENE}/output/edited.sog`, by: "bob@example.com" }); // prettier-ignore
    expect(transforms[0]).toContain("--filter-box=-1,-2,-3,1,2,3");
    expect(transforms[0].at(-1)).toMatch(/edited\.sog$/);
    expect(storage.saved.at(-1)[1]).toHaveLength(2);
  });

  it("converts saves pressed at the same time one by one", async () => {
    let running = 0;
    let overlapped = false;
    transform = async () => {
      overlapped ||= running > 0;
      running += 1;
      await new Promise((r) => setTimeout(r, 30));
      running -= 1;
    };
    await runHook();
    const alice = await connect(ALICE);
    const bob = await connect(BOB);
    // 2つの保存をほぼ同時に送り、変換が重ならないことを確かめる。
    alice.socket.send(JSON.stringify({ type: "save" }));
    bob.socket.send(JSON.stringify({ type: "save" }));
    await waitFor(() => alice.messages.filter((m) => m.type === "saved").length === 2);
    expect(overlapped).toBe(false);
  });

  it("accepts edits only after a valid join", async () => {
    await runHook();
    const stranger = await connect();
    stranger.socket.send(JSON.stringify(crop([0, 0, 0], [1, 1, 1])));
    await waitFor(() => stranger.messages.at(-1)?.message === "join the session first");
    stranger.socket.send(JSON.stringify({ type: "join", ticket: ticket(ALICE, { secret: "other" }) }));
    await waitFor(() => stranger.messages.at(-1)?.message === "the ticket is invalid");
    const alice = await connect(ALICE);
    await waitFor(() => alice.messages.at(-1)?.type === "state");
    expect(alice.messages.at(-1).participants).toEqual(["alice@example.com"]);
    expect(stranger.messages.every((m) => m.type === "error")).toBe(true);
  });

  it("reports invalid messages only to the sender", async () => {
    await runHook();
    const alice = await connect(ALICE);
    const bob = await connect(BOB);
    alice.socket.send("not json");
    await waitFor(() => alice.messages.at(-1)?.type === "error");
    expect(bob.messages.every((m) => m.type !== "error")).toBe(true);
  });

  it("holds messages that arrive before the run hook until the session is ready", async () => {
    const alice = await connect(ALICE);
    alice.socket.send(JSON.stringify(crop([0, 0, 0], [1, 1, 1])));
    await new Promise((r) => setTimeout(r, 50));
    expect(alice.messages).toEqual([]);
    await runHook();
    await waitFor(() => alice.messages.at(-1)?.ops?.length === 2);
    expect(alice.messages.every((m) => m.type === "state")).toBe(true);
  });

  it("stores the history before suspending", async () => {
    await runHook();
    expect((await hook("suspend")).status).toBe(200);
    expect(storage.saved).toEqual([[SCENE, [{ kind: "crop", min: [0, 0, 0], max: [9, 9, 9] }]]]);
  });
});
