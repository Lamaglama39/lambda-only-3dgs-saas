import { createHmac, randomBytes, randomUUID } from "node:crypto";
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
import { ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const REUSABLE_MICROVM_STATES = new Set(["PENDING", "RUNNING", "SUSPENDING", "SUSPENDED"]);
// CognitoのListUsersのフィルターに入れるので、引用符とバックスラッシュを含むものは受け付けない。
const EMAIL = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,189}$/;
const SESSION_TICKET_MS = 60 * 60 * 1000;

/**
 * Build the API app.
 * @param {object} deps
 * @param {{verify(token: string): Promise<{sub: string}>}} deps.verifier Cognito access token verifier
 * @param {import("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient} deps.ddb
 * @param {import("@aws-sdk/client-s3").S3Client} deps.s3
 * @param {import("@aws-sdk/client-lambda-microvms").LambdaMicrovmsClient} deps.microvms
 * @param {import("@aws-sdk/client-cognito-identity-provider").CognitoIdentityProviderClient} deps.cognito
 * @param {Record<string, string>} deps.config tables, bucket, user pool and MicroVM settings
 */
export function createApp({ verifier, ddb, s3, microvms, cognito, config }) {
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

  /**
   * Load a scene the caller owns or that is shared with them, with the caller's role ("owner" or "member").
   * Scenes the caller cannot see look the same as missing ones.
   */
  async function sceneFor(c) {
    const sceneId = c.req.param("id");
    if (!UUID.test(sceneId)) return null;
    const userId = c.get("userId");
    const { Item: scene } = await ddb.send(new GetCommand({ TableName: config.table, Key: { sceneId } }));
    if (!scene) return null;
    if (scene.ownerId === userId) return { scene, role: "owner" };
    const { Item: share } = await ddb.send(new GetCommand({ TableName: config.sharesTable, Key: { sceneId, userId } }));
    return share ? { scene, role: "member" } : null;
  }

  /** The first user matching a ListUsers filter, as { sub, email }. */
  async function findUser(filter) {
    const { Users } = await cognito.send(new ListUsersCommand({ UserPoolId: config.userPoolId, Filter: filter, Limit: 1 })); // prettier-ignore
    if (!Users?.length) return null;
    const attributes = Object.fromEntries(Users[0].Attributes.map(({ Name, Value }) => [Name, Value]));
    return { sub: attributes.sub, email: attributes.email };
  }

  // アクセストークンにはメールアドレスがないので、Cognitoから引いて覚えておく(メールアドレスは変えない前提)。
  const emails = new Map();
  async function emailOf(sub) {
    const email = emails.get(sub) ?? (await findUser(`sub = "${sub}"`))?.email;
    if (email) emails.set(sub, email);
    return email ?? "";
  }

  const notFound = (c) => c.json({ message: "not found" }, 404);
  const ownerOnly = (c) => c.json({ message: "only the owner can do this" }, 403);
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
    const userId = c.get("userId");
    const [{ Items: owned }, { Items: shares }] = await Promise.all([
      ddb.send(
        new QueryCommand({
          TableName: config.table,
          IndexName: "byOwner",
          KeyConditionExpression: "ownerId = :o",
          ExpressionAttributeValues: { ":o": userId },
        }),
      ),
      ddb.send(
        new QueryCommand({
          TableName: config.sharesTable,
          IndexName: "byUser",
          KeyConditionExpression: "userId = :u",
          ExpressionAttributeValues: { ":u": userId },
        }),
      ),
    ]);
    // shortcut: 共有されたシーンを1件ずつ読む。共有が数百件になったらBatchGetItemにする。
    const shared = await Promise.all(
      shares.map(({ sceneId }) => ddb.send(new GetCommand({ TableName: config.table, Key: { sceneId } }))),
    );
    const items = [
      ...owned.map((item) => [item, "owner"]),
      // 共有の後に消されたシーンは飛ばす。
      ...shared.filter(({ Item }) => Item).map(({ Item }) => [Item, "member"]),
    ].sort(([a], [b]) => b.createdAt.localeCompare(a.createdAt));
    const scenes = await Promise.all(
      items.map(async ([item, role]) => ({
        ...publicScene(item, role),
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
    return c.json({ scene: publicScene(scene, "owner"), upload }, 201);
  });

  app.get("/scenes/:id", async (c) => {
    const access = await sceneFor(c);
    if (!access) return notFound(c);
    const { scene, role } = access;
    const ready = scene.status === "READY" && scene.sogKey;
    return c.json({
      scene: publicScene(scene, role),
      members: (await sharesOf(scene.sceneId)).map(({ userId, email }) => ({ userId, email })),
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
    const { scene } = (await sceneFor(c)) ?? {};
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
    const { scene } = (await sceneFor(c)) ?? {};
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
    const access = await sceneFor(c);
    if (!access) return notFound(c);
    if (access.role !== "owner") return ownerOnly(c);
    const { scene } = access;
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
    return c.json({ scene: publicScene(Attributes, "owner") });
  });

  app.delete("/scenes/:id", async (c) => {
    const access = await sceneFor(c);
    if (!access) return notFound(c);
    if (access.role !== "owner") return ownerOnly(c);
    const { scene } = access;
    if (scene.microvmId) {
      await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: scene.microvmId })).catch((error) => {
        console.warn("terminate failed", error.name);
      });
    }
    for (const prefix of [`uploads/${scene.sceneId}/`, `work/${scene.sceneId}/`, `scenes/${scene.sceneId}/`]) {
      await deletePrefix(s3, config.bucket, prefix);
    }
    await ddb.send(new DeleteCommand({ TableName: config.table, Key: { sceneId: scene.sceneId } }));
    // シーンを先に消す。共有が残っても、一覧は消えたシーンを飛ばす。
    for (const { userId } of await sharesOf(scene.sceneId)) {
      await ddb.send(new DeleteCommand({ TableName: config.sharesTable, Key: { sceneId: scene.sceneId, userId } }));
    }
    return c.body(null, 204);
  });

  async function sharesOf(sceneId) {
    const { Items } = await ddb.send(
      new QueryCommand({
        TableName: config.sharesTable,
        KeyConditionExpression: "sceneId = :s",
        ExpressionAttributeValues: { ":s": sceneId },
      }),
    );
    return Items;
  }

  app.post("/scenes/:id/shares", async (c) => {
    const access = await sceneFor(c);
    if (!access) return notFound(c);
    if (access.role !== "owner") return ownerOnly(c);
    const { scene } = access;
    const body = await c.req.json().catch(() => ({}));
    const email = typeof body.email === "string" ? body.email.trim() : "";
    if (!EMAIL.test(email)) return c.json({ message: "a valid email is required" }, 400);
    const user = await findUser(`email = "${email}"`);
    if (!user) return c.json({ message: "no user has this email" }, 404);
    if (user.sub === scene.ownerId) return c.json({ message: "the owner cannot be added" }, 400);
    await ddb.send(
      new PutCommand({
        TableName: config.sharesTable,
        Item: { sceneId: scene.sceneId, userId: user.sub, email: user.email, sharedAt: new Date().toISOString() },
      }),
    );
    // 共有されたユーザーの画面に所有者を出すため、初めて共有したときに所有者のメールアドレスを入れる。
    if (!scene.ownerEmail) {
      await ddb.send(
        new UpdateCommand({
          TableName: config.table,
          Key: { sceneId: scene.sceneId },
          UpdateExpression: "SET ownerEmail = :e",
          ConditionExpression: "attribute_exists(sceneId)",
          ExpressionAttributeValues: { ":e": await emailOf(scene.ownerId) },
        }),
      );
    }
    return c.json({ member: { userId: user.sub, email: user.email } }, 201);
  });

  app.delete("/scenes/:id/shares/:userId", async (c) => {
    const access = await sceneFor(c);
    if (!access) return notFound(c);
    // 画面は自分のユーザーID(sub)を知らないので、meで自分を指せるようにする。
    const userId = c.req.param("userId") === "me" ? c.get("userId") : c.req.param("userId");
    // 共有されたユーザーは、自分の共有だけ外せる(共有から外れる)。
    if (access.role !== "owner" && userId !== c.get("userId")) return ownerOnly(c);
    await ddb.send(new DeleteCommand({ TableName: config.sharesTable, Key: { sceneId: access.scene.sceneId, userId } })); // prettier-ignore
    return c.body(null, 204);
  });

  app.post("/scenes/:id/session", async (c) => {
    const { scene } = (await sceneFor(c)) ?? {};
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
    const userId = c.get("userId");
    return c.json({
      endpoint: microvm.endpoint,
      token: authToken["X-aws-proxy-auth"],
      port: Number(config.sessionPort),
      ticket: signTicket({ sub: userId, email: await emailOf(userId), exp: Date.now() + SESSION_TICKET_MS }, microvm.secret), // prettier-ignore
    });
  });

  /** The scene's MicroVM with its ticket secret, when it can be reused. */
  async function currentMicrovm(scene) {
    if (!scene.microvmId) return null;
    try {
      const microvm = await microvms.send(new GetMicrovmCommand({ microvmIdentifier: scene.microvmId }));
      if (!REUSABLE_MICROVM_STATES.has(microvm.state)) return null;
      // 停止中のMicroVMは、起動したときのコードのまま再開する。セッションのコードを更新した後は起動し直す。
      if (scene.microvmCode !== config.sessionCode || !scene.sessionSecret) {
        await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: scene.microvmId }));
        return null;
      }
      return { ...microvm, secret: scene.sessionSecret };
    } catch (error) {
      if (error.name === "ResourceNotFoundException") return null;
      throw error;
    }
  }

  async function startMicrovm(scene) {
    // 参加者の証明(ticket)の署名の鍵。MicroVMごとに作り、MicroVMにはrunフックで渡す。
    const secret = randomBytes(32).toString("base64url");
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
          sessionSecret: secret,
        }),
      }),
    );
    try {
      // 同時に開始されたときは、先に保存した方のMicroVMを使う。
      await ddb.send(
        new UpdateCommand({
          TableName: config.table,
          Key: { sceneId: scene.sceneId },
          UpdateExpression: "SET microvmId = :new, microvmCode = :code, sessionSecret = :secret",
          ConditionExpression: scene.microvmId ? "microvmId = :old" : "attribute_not_exists(microvmId)",
          ExpressionAttributeValues: {
            ":new": microvm.microvmId,
            ":code": config.sessionCode,
            ":secret": secret,
            ...(scene.microvmId && { ":old": scene.microvmId }),
          },
        }),
      );
      return { ...microvm, secret };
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

function publicScene(item, role) {
  const { sceneId, title, cutout, status, progress, error, frameCount, ownerEmail, createdAt, uploadedAt, completedAt, updatedAt } = item; // prettier-ignore
  return { sceneId, title, cutout, status, progress, error, frameCount, ownerEmail, role, createdAt, uploadedAt, completedAt, updatedAt }; // prettier-ignore
}

/** Sign who joins the editing session, for the MicroVM to check (session/src/ticket.mjs). exp is in epoch milliseconds. */
function signTicket(user, secret) {
  const body = Buffer.from(JSON.stringify(user)).toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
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
