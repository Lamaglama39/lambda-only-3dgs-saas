import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { WebSocketServer } from "ws";
import { EditState, parseMessage } from "./state.mjs";
import { transformArgs } from "./splat.mjs";

const HOOK_PREFIX = "/aws/lambda-microvms/runtime/v1/";

/**
 * Create the WebSocket app server and the lifecycle hook server of the MicroVM.
 * @param {object} deps
 * @param {(payload: object) => object} deps.createStorage returns loadOps, saveOps, downloadPly and uploadEdited
 *   for the resources named in the run hook payload (S3 and DynamoDB in production)
 * @param {(args: string[]) => Promise<void>} deps.splatTransform
 * @param {string} deps.workDir
 */
export function createServers({ createStorage, splatTransform, workDir }) {
  let scene = null; // { sceneId, plyKey, plyReady }
  let storage = null;
  let state = new EditState();

  const app = createServer((req, res) => res.writeHead(426).end("use a WebSocket"));
  const sockets = new WebSocketServer({ server: app });

  const send = (socket, message) => socket.send(JSON.stringify(message));
  const broadcast = (message) => sockets.clients.forEach((socket) => send(socket, message));
  const snapshot = () => ({
    type: "state",
    ops: state.ops,
    revision: state.revision,
    participants: sockets.clients.size,
  });

  sockets.on("connection", (socket) => {
    broadcast(snapshot());
    socket.on("close", () => broadcast(snapshot()));
    socket.on("message", async (raw) => {
      try {
        const message = parseMessage(raw.toString());
        if (!scene) throw new Error("the session is not ready");
        if (message.type === "save") {
          send(socket, { type: "saved", ...(await save()) });
          return;
        }
        if (state.apply(message)) broadcast(snapshot());
      } catch (error) {
        send(socket, { type: "error", message: error.message });
      }
    });
  });

  async function save() {
    await scene.plyReady;
    const output = `${workDir}/edited.sog`;
    await splatTransform(transformArgs(`${workDir}/scene.ply`, output, state.boxes()));
    const editedSogKey = await storage.uploadEdited(scene.sceneId, output);
    await storage.saveOps(scene.sceneId, state.ops);
    return { editedSogKey, revision: state.revision };
  }

  const hooks = createServer(async (req, res) => {
    const hook = req.method === "POST" && req.url.startsWith(HOOK_PREFIX) ? req.url.slice(HOOK_PREFIX.length) : null;
    try {
      if (hook === "run") {
        const { runHookPayload } = JSON.parse(await readBody(req));
        const payload = JSON.parse(runHookPayload);
        const { sceneId, plyKey } = payload;
        storage = createStorage(payload);
        await mkdir(workDir, { recursive: true });
        state = new EditState(await storage.loadOps(sceneId));
        // .plyは大きいので裏で取得する。/runは60秒以内に返す必要があり、取得を待つのは保存のときだけでよい。
        const plyReady = storage.downloadPly(plyKey, `${workDir}/scene.ply`);
        plyReady.catch((error) => console.error("ply download failed", error));
        scene = { sceneId, plyKey, plyReady };
      } else if ((hook === "suspend" || hook === "terminate") && scene) {
        await storage.saveOps(scene.sceneId, state.ops);
      } else if (!["ready", "validate", "resume", "suspend", "terminate"].includes(hook)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200).end();
    } catch (error) {
      console.error(`hook ${hook} failed`, error);
      res.writeHead(500).end();
    }
  });

  return { app, hooks, sockets };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}
