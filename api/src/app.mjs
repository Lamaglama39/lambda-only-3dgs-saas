import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const REUSABLE_MICROVM_STATES = new Set(["PENDING", "RUNNING", "SUSPENDING", "SUSPENDED"]);

/**
 * Build the API app.
 * @param {object} deps
 * @param {{verify(token: string): Promise<{sub: string}>}} deps.verifier Cognito access token verifier
 * @param {import("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient} deps.ddb
 * @param {import("@aws-sdk/client-s3").S3Client} deps.s3
 * @param {import("@aws-sdk/client-lambda-microvms").LambdaMicrovmsClient} deps.microvms
 * @param {Record<string, string>} deps.config table, bucket and MicroVM settings
 */
export function createApp({ verifier, ddb, s3, microvms, config }) {
  const app = new Hono().basePath("/api");

  app.onError((error, c) => {
    console.error(error);
    return c.json({ message: "internal error" }, 500);
  });

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    try {
      c.set("userId", (await verifier.verify(token)).sub);
    } catch {
      return c.json({ message: "unauthorized" }, 401);
    }
    await next();
  });

  /** Load the caller's own scene. Other users' scenes look the same as missing ones. */
  async function ownScene(c) {
    const sceneId = c.req.param("id");
    if (!UUID.test(sceneId)) return null;
    const { Item } = await ddb.send(new GetCommand({ TableName: config.table, Key: { sceneId } }));
    if (!Item || Item.ownerId !== c.get("userId")) return null;
    return Item;
  }

  const notFound = (c) => c.json({ message: "not found" }, 404);
  const sign = (key, filename) =>
    getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: key,
        ResponseContentDisposition: filename && attachment(filename),
      }),
      { expiresIn: 60 * 60 },
    );

  app.get("/scenes", async (c) => {
    const { Items } = await ddb.send(
      new QueryCommand({
        TableName: config.table,
        IndexName: "byOwner",
        KeyConditionExpression: "ownerId = :o",
        ExpressionAttributeValues: { ":o": c.get("userId") },
        ScanIndexForward: false,
      }),
    );
    const scenes = await Promise.all(
      Items.map(async (item) => ({
        ...publicScene(item),
        // ビューアで撮った最初の視点の画像があればそれ、なければ動画のフレームを出す。
        thumbnailUrl: item.previewKey || item.thumbnailKey ? await sign(item.previewKey ?? item.thumbnailKey) : null,
      })),
    );
    return c.json({ scenes });
  });

  app.post("/scenes", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
    if (!title) return c.json({ message: "title is required" }, 400);
    const now = new Date().toISOString();
    const scene = {
      sceneId: randomUUID(),
      ownerId: c.get("userId"),
      title,
      // 物体だけを切り抜くか(ろくろ撮影など)。extractが背景を黒にする。
      cutout: body.cutout === true,
      status: "UPLOADING",
      createdAt: now,
      updatedAt: now,
    };
    await ddb.send(new PutCommand({ TableName: config.table, Item: scene }));
    const upload = await createPresignedPost(s3, {
      Bucket: config.bucket,
      Key: `uploads/${scene.sceneId}/video`,
      Conditions: [
        ["content-length-range", 1, MAX_UPLOAD_BYTES],
        ["starts-with", "$Content-Type", "video/"],
      ],
      Expires: 15 * 60,
    });
    return c.json({ scene: publicScene(scene), upload }, 201);
  });

  app.get("/scenes/:id", async (c) => {
    const scene = await ownScene(c);
    if (!scene) return notFound(c);
    const ready = scene.status === "READY" && scene.sogKey;
    return c.json({
      scene: publicScene(scene),
      // 生成の進み具合(progressのステップ数)を割合で出すための上限。
      trainingSteps: Number(config.trainingSteps),
      // ビューアの最初の視点。自分を中心に回って撮ったシーンは、撮影した位置から見回す。
      startView: scene.startView ? JSON.parse(scene.startView) : { mode: "orbit" },
      // 表示中のシーン(切り抜いた後があればそれ)のサムネイルがまだないとき、画面が撮って送る。
      needsPreview: Boolean(ready) && scene.previewSource !== (scene.editedSogKey ?? scene.sogKey),
      sogUrl: ready ? await sign(scene.sogKey) : null,
      editedSogUrl: scene.editedSogKey ? await sign(scene.editedSogKey) : null,
      // .sogは表示中のもの(切り抜いた後があればそれ)、.plyは切り抜く前の元データ(ほかのツールで使う)。
      downloads: ready
        ? {
            sog: await sign(scene.editedSogKey ?? scene.sogKey, `${scene.title}.sog`),
            ply: await sign(scene.plyKey, `${scene.title}.ply`),
          }
        : null,
    });
  });

  app.post("/scenes/:id/preview", async (c) => {
    const scene = await ownScene(c);
    if (!scene) return notFound(c);
    if (scene.status !== "READY") return c.json({ message: "the scene is not ready" }, 409);
    // 画像は数十KBあり、WAFの本文の大きさの制限(8KB)にかかるため、APIを通さずS3へ直接送らせる。
    const upload = await createPresignedPost(s3, {
      Bucket: config.bucket,
      Key: previewKey(scene.sceneId),
      Conditions: [
        ["content-length-range", 1, MAX_PREVIEW_BYTES],
        ["eq", "$Content-Type", "image/jpeg"],
      ],
      Expires: 5 * 60,
    });
    return c.json({ upload });
  });

  app.put("/scenes/:id/preview", async (c) => {
    const scene = await ownScene(c);
    if (!scene) return notFound(c);
    if (scene.status !== "READY") return c.json({ message: "the scene is not ready" }, 409);
    const key = previewKey(scene.sceneId);
    const exists = await s3.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key })).then(
      () => true,
      () => false,
    );
    if (!exists) return c.json({ message: "the preview has not been uploaded" }, 409);
    await ddb.send(
      new UpdateCommand({
        TableName: config.table,
        Key: { sceneId: scene.sceneId },
        UpdateExpression: "SET previewKey = :key, previewSource = :source",
        ConditionExpression: "attribute_exists(sceneId)",
        ExpressionAttributeValues: { ":key": key, ":source": scene.editedSogKey ?? scene.sogKey },
      }),
    );
    return c.body(null, 204);
  });

  app.patch("/scenes/:id", async (c) => {
    const scene = await ownScene(c);
    if (!scene) return notFound(c);
    const body = await c.req.json().catch(() => ({}));
    const fields = {};
    if (typeof body.title === "string" && body.title.trim()) fields.title = body.title.trim().slice(0, 100);
    if (!Object.keys(fields).length) return c.json({ message: "nothing to update" }, 400);
    fields.updatedAt = new Date().toISOString();
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: config.table,
        Key: { sceneId: scene.sceneId },
        UpdateExpression:
          "SET " +
          Object.keys(fields)
            .map((k) => `#${k} = :${k}`)
            .join(", "),
        ExpressionAttributeNames: Object.fromEntries(Object.keys(fields).map((k) => [`#${k}`, k])),
        ExpressionAttributeValues: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`:${k}`, v])),
        ReturnValues: "ALL_NEW",
      }),
    );
    return c.json({ scene: publicScene(Attributes) });
  });

  app.delete("/scenes/:id", async (c) => {
    const scene = await ownScene(c);
    if (!scene) return notFound(c);
    if (scene.microvmId) {
      await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: scene.microvmId })).catch((error) => {
        console.warn("terminate failed", error.name);
      });
    }
    for (const prefix of [`uploads/${scene.sceneId}/`, `work/${scene.sceneId}/`, `scenes/${scene.sceneId}/`]) {
      await deletePrefix(s3, config.bucket, prefix);
    }
    await ddb.send(new DeleteCommand({ TableName: config.table, Key: { sceneId: scene.sceneId } }));
    return c.body(null, 204);
  });

  app.post("/scenes/:id/session", async (c) => {
    const scene = await ownScene(c);
    if (!scene) return notFound(c);
    if (scene.status !== "READY") return c.json({ message: "the scene is not ready" }, 409);

    const microvm = (await currentMicrovm(scene)) ?? (await startMicrovm(scene));
    const { authToken } = await microvms.send(
      new CreateMicrovmAuthTokenCommand({
        microvmIdentifier: microvm.microvmId,
        expirationInMinutes: 60,
        // フック(9000番)に届かないように、アプリのポートだけを許可する。
        allowedPorts: [{ port: Number(config.sessionPort) }],
      }),
    );
    return c.json({
      endpoint: microvm.endpoint,
      token: authToken["X-aws-proxy-auth"],
      port: Number(config.sessionPort),
    });
  });

  async function currentMicrovm(scene) {
    if (!scene.microvmId) return null;
    try {
      const microvm = await microvms.send(new GetMicrovmCommand({ microvmIdentifier: scene.microvmId }));
      return REUSABLE_MICROVM_STATES.has(microvm.state) ? microvm : null;
    } catch (error) {
      if (error.name === "ResourceNotFoundException") return null;
      throw error;
    }
  }

  async function startMicrovm(scene) {
    const microvm = await microvms.send(
      new RunMicrovmCommand({
        imageIdentifier: config.microvmImageArn,
        executionRoleArn: config.microvmRoleArn,
        ingressNetworkConnectors: [config.ingressConnectorArn],
        egressNetworkConnectors: [config.egressConnectorArn],
        idlePolicy: { autoResumeEnabled: true, maxIdleDurationSeconds: 15 * 60, suspendedDurationSeconds: 8 * 60 * 60 },
        maximumDurationInSeconds: 8 * 60 * 60,
        // MicroVMのイメージには環境変数を持たせず、使うリソースを起動のたびに渡す。
        runHookPayload: JSON.stringify({
          sceneId: scene.sceneId,
          plyKey: scene.plyKey,
          bucket: config.bucket,
          table: config.table,
          region: config.region,
        }),
      }),
    );
    try {
      // 同時に開始されたときは、先に保存した方のMicroVMを使う。
      await ddb.send(
        new UpdateCommand({
          TableName: config.table,
          Key: { sceneId: scene.sceneId },
          UpdateExpression: "SET microvmId = :new",
          ConditionExpression: scene.microvmId ? "microvmId = :old" : "attribute_not_exists(microvmId)",
          ExpressionAttributeValues: { ":new": microvm.microvmId, ...(scene.microvmId && { ":old": scene.microvmId }) },
        }),
      );
      return microvm;
    } catch (error) {
      if (error.name !== "ConditionalCheckFailedException") throw error;
      await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: microvm.microvmId }));
      const { Item } = await ddb.send(new GetCommand({ TableName: config.table, Key: { sceneId: scene.sceneId } }));
      const existing = await currentMicrovm(Item);
      if (!existing) throw new Error("the session could not be started");
      return existing;
    }
  }

  return app;
}

const previewKey = (sceneId) => `scenes/${sceneId}/output/preview.jpg`;

function publicScene(item) {
  const { sceneId, title, cutout, status, progress, error, frameCount, createdAt, uploadedAt, completedAt, updatedAt } = item; // prettier-ignore
  return { sceneId, title, cutout, status, progress, error, frameCount, createdAt, uploadedAt, completedAt, updatedAt }; // prettier-ignore
}

/** Content-Disposition that saves the file under the given name, encoded per RFC 5987 so Japanese titles work. */
function attachment(filename) {
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`); // prettier-ignore
  return `attachment; filename*=UTF-8''${encoded}`;
}

async function deletePrefix(s3, bucket, prefix) {
  let token;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    const keys = (page.Contents ?? []).map(({ Key }) => ({ Key }));
    if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys } }));
    token = page.NextContinuationToken;
  } while (token);
}
