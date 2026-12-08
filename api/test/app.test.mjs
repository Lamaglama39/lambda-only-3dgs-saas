import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { createApp } from "../src/app.mjs";
import { verifyTicket } from "../../session/src/ticket.mjs";

const SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1", credentials }));
const s3 = new S3Client({ region: "ap-northeast-1", credentials });
const microvms = new LambdaMicrovmsClient({ region: "ap-northeast-1", credentials });
const cognito = new CognitoIdentityProviderClient({ region: "ap-northeast-1", credentials });
const ddbMock = mockClient(ddb);
const s3Mock = mockClient(s3);
const microvmsMock = mockClient(microvms);
const cognitoMock = mockClient(cognito);

const app = createApp({
  // テストでは、トークンの文字列をそのままユーザーIDとして扱う。
  verifier: { verify: async (token) => (token ? { sub: token } : Promise.reject(new Error("no token"))) },
  ddb,
  s3,
  microvms,
  cognito,
  config: {
    table: "scenes",
    sharesTable: "shares",
    userPoolId: "pool",
    bucket: "data",
    region: "ap-northeast-1",
    microvmImageArn: "arn:aws:lambda:ap-northeast-1:111122223333:microvm-image:session",
    microvmRoleArn: "arn:aws:iam::111122223333:role/session",
    ingressConnectorArn: "ingress",
    egressConnectorArn: "egress",
    sessionPort: "8080",
    sessionCode: "session-1",
    trainingSteps: "30000",
  },
});

const request = (path, { user = "alice", method = "GET", body } = {}) =>
  app.request(`/api${path}`, {
    method,
    headers: { ...(user && { authorization: `Bearer ${user}` }), "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });

const scene = (fields = {}) => ({ sceneId: SCENE, ownerId: "alice", title: "desk", status: "READY", createdAt: "2026-12-01T00:00:00Z", sogKey: `scenes/${SCENE}/output/scene.sog`, plyKey: `scenes/${SCENE}/output/scene.ply`, ...fields }); // prettier-ignore

const cognitoUser = (sub, email) => ({ Attributes: [{ Name: "sub", Value: sub }, { Name: "email", Value: email }] }); // prettier-ignore
const share = (userId, email) => ({ sceneId: SCENE, userId, email, sharedAt: "2026-12-08T00:00:00Z" });

beforeEach(() => {
  ddbMock.reset();
  s3Mock.reset();
  microvmsMock.reset();
  cognitoMock.reset();
  // 共有は、テストで指定しない限りない。
  ddbMock.on(GetCommand, { TableName: "shares" }).resolves({});
  ddbMock.on(QueryCommand, { TableName: "shares" }).resolves({ Items: [] });
  ddbMock.on(QueryCommand, { TableName: "shares", IndexName: "byUser" }).resolves({ Items: [] });
  // aws-sdk-client-mockは後に定義したものを優先するので、条件のないものを先に定義する。
  cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
  for (const [sub, email] of [
    ["alice", "alice@example.com"],
    ["bob", "bob@example.com"],
  ]) {
    cognitoMock.on(ListUsersCommand, { Filter: `sub = "${sub}"` }).resolves({ Users: [cognitoUser(sub, email)] });
    cognitoMock.on(ListUsersCommand, { Filter: `email = "${email}"` }).resolves({ Users: [cognitoUser(sub, email)] });
  }
});

describe("authentication", () => {
  it("rejects requests without a valid token", async () => {
    expect((await request("/scenes", { user: null })).status).toBe(401);
  });
});

describe("scenes", () => {
  it("creates a scene and returns a presigned POST for the video", async () => {
    ddbMock.on(PutCommand).resolves({});
    const res = await request("/scenes", { method: "POST", body: { title: "  desk  " } });
    expect(res.status).toBe(201);
    const { scene: created, upload } = await res.json();
    const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item;
    expect(item).toMatchObject({ ownerId: "alice", title: "desk", cutout: false, status: "UPLOADING" });
    expect(created.sceneId).toBe(item.sceneId);
    expect(upload.url).toContain("data");
    expect(upload.fields.key).toBe(`uploads/${item.sceneId}/video`);
    const policy = JSON.parse(Buffer.from(upload.fields.Policy, "base64").toString());
    expect(policy.conditions).toContainEqual(["content-length-range", 1, 500 * 1024 * 1024]);
    expect(policy.conditions).toContainEqual(["starts-with", "$Content-Type", "video/"]);
  });

  it("stores the cutout choice only when it is exactly true", async () => {
    ddbMock.on(PutCommand).resolves({});
    await request("/scenes", { method: "POST", body: { title: "pot", cutout: true } });
    await request("/scenes", { method: "POST", body: { title: "pot", cutout: "yes" } });
    const items = ddbMock.commandCalls(PutCommand).map((call) => call.args[0].input.Item);
    expect(items.map((item) => item.cutout)).toEqual([true, false]);
  });

  it("requires a title", async () => {
    expect((await request("/scenes", { method: "POST", body: {} })).status).toBe(400);
  });

  it("lists the caller's scenes from the owner index", async () => {
    ddbMock.on(QueryCommand, { TableName: "scenes" }).resolves({ Items: [scene()] });
    const res = await request("/scenes");
    expect((await res.json()).scenes[0].sceneId).toBe(SCENE);
    expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
      IndexName: "byOwner",
      ExpressionAttributeValues: { ":o": "alice" },
    });
  });

  it("returns a signed URL for a ready scene", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    const body = await (await request(`/scenes/${SCENE}`)).json();
    expect(body.trainingSteps).toBe(30000);
    expect(body.sogUrl).toContain(`scenes/${SCENE}/output/scene.sog`);
    expect(body.sogUrl).toContain("X-Amz-Signature");
    expect(body.scene).not.toHaveProperty("sogKey");
  });

  it("returns download URLs that save under the scene title", async () => {
    ddbMock
      .on(GetCommand, { TableName: "scenes" })
      .resolves({ Item: scene({ title: "机(1)", editedSogKey: `scenes/${SCENE}/output/edited.sog` }) });
    const { downloads } = await (await request(`/scenes/${SCENE}`)).json();
    const disposition = (url) => new URL(url).searchParams.get("response-content-disposition");
    expect(downloads.sog).toContain(`scenes/${SCENE}/output/edited.sog`);
    expect(disposition(downloads.sog)).toBe("attachment; filename*=UTF-8''%E6%9C%BA%281%29.sog");
    expect(downloads.ply).toContain(`scenes/${SCENE}/output/scene.ply`);
  });

  it("hides other users' scenes from every scene endpoint", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    for (const [method, path] of [
      ["GET", ""],
      ["PATCH", ""],
      ["DELETE", ""],
      ["POST", "/preview"],
      ["POST", "/session"],
      ["POST", "/shares"],
      ["DELETE", "/shares/bob"],
    ]) {
      const body = method === "PATCH" ? { title: "x" } : path === "/shares" ? { email: "bob@example.com" } : undefined;
      const res = await request(`/scenes/${SCENE}${path}`, { user: "bob", method, body });
      expect(res.status).toBe(404);
    }
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("lists the caller's scenes with thumbnails and timestamps", async () => {
    const thumbnailKey = `scenes/${SCENE}/output/thumbnail.jpg`;
    ddbMock
      .on(QueryCommand, { TableName: "scenes" })
      .resolves({ Items: [scene({ thumbnailKey, uploadedAt: "u", completedAt: "c" }), scene()] });
    const { scenes } = await (await request("/scenes")).json();
    expect(scenes[0].thumbnailUrl).toContain(thumbnailKey);
    expect(scenes[0]).toMatchObject({ uploadedAt: "u", completedAt: "c" });
    expect(scenes[1].thumbnailUrl).toBeNull();
  });

  it("returns 404 for malformed IDs without reading the table", async () => {
    expect((await request("/scenes/not-a-uuid")).status).toBe(404);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("returns where the viewer should start", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    expect((await (await request(`/scenes/${SCENE}`)).json()).startView).toEqual({ mode: "orbit" });
    const inside = { mode: "inside", position: [1, 0, 2], target: [2, 0, 2] };
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ startView: JSON.stringify(inside) }) });
    expect((await (await request(`/scenes/${SCENE}`)).json()).startView).toEqual(inside);
  });

  it("asks for a preview until one exists for the scene being shown", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    expect((await (await request(`/scenes/${SCENE}`)).json()).needsPreview).toBe(true);
    ddbMock
      .on(GetCommand, { TableName: "scenes" })
      .resolves({ Item: scene({ previewSource: `scenes/${SCENE}/output/scene.sog` }) });
    expect((await (await request(`/scenes/${SCENE}`)).json()).needsPreview).toBe(false);
    // 切り抜いて保存すると、表示するシーンが変わるので撮り直す。
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({
      Item: scene({
        previewSource: `scenes/${SCENE}/output/scene.sog`,
        editedSogKey: `scenes/${SCENE}/output/edited.sog`,
      }),
    });
    expect((await (await request(`/scenes/${SCENE}`)).json()).needsPreview).toBe(true);
  });

  it("issues a preview upload and records it once the image is in S3", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    const { upload } = await (await request(`/scenes/${SCENE}/preview`, { method: "POST" })).json();
    expect(upload.fields.key).toBe(`scenes/${SCENE}/output/preview.jpg`);

    s3Mock.on(HeadObjectCommand).rejects(new Error("NotFound"));
    expect((await request(`/scenes/${SCENE}/preview`, { method: "PUT" })).status).toBe(409);

    s3Mock.on(HeadObjectCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    expect((await request(`/scenes/${SCENE}/preview`, { method: "PUT" })).status).toBe(204);
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues).toEqual({
      ":key": `scenes/${SCENE}/output/preview.jpg`,
      ":source": `scenes/${SCENE}/output/scene.sog`,
    });
  });

  it("prefers the preview over the video frame in the list", async () => {
    ddbMock.on(QueryCommand, { TableName: "scenes" }).resolves({
      Items: [
        scene({
          previewKey: `scenes/${SCENE}/output/preview.jpg`,
          thumbnailKey: `scenes/${SCENE}/output/thumbnail.jpg`,
        }),
      ],
    });
    const { scenes } = await (await request("/scenes")).json();
    expect(scenes[0].thumbnailUrl).toContain("preview.jpg");
  });

  it("renames a scene and ignores fields that cannot be changed", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    ddbMock.on(UpdateCommand).resolves({ Attributes: scene({ title: "机" }) });
    const res = await request(`/scenes/${SCENE}`, { method: "PATCH", body: { title: "  机 ", shared: true } });
    expect((await res.json()).scene.title).toBe("机");
    const values = ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues;
    expect(values[":title"]).toBe("机");
    expect(values).not.toHaveProperty(":shared");
  });

  it("deletes the objects, the MicroVM and the item", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ microvmId: "mvm-1" }) });
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "k1" }] });
    s3Mock.on(DeleteObjectsCommand).resolves({});
    microvmsMock.on(TerminateMicrovmCommand).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
    expect((await request(`/scenes/${SCENE}`, { method: "DELETE" })).status).toBe(204);
    const prefixes = s3Mock.commandCalls(ListObjectsV2Command).map((c) => c.args[0].input.Prefix);
    expect(prefixes).toEqual([`uploads/${SCENE}/`, `work/${SCENE}/`, `scenes/${SCENE}/`]);
    expect(microvmsMock.commandCalls(TerminateMicrovmCommand)[0].args[0].input.microvmIdentifier).toBe("mvm-1");
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1);
  });

  it("deletes the shares of a deleted scene", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    ddbMock.on(QueryCommand, { TableName: "shares" }).resolves({ Items: [share("bob", "bob@example.com")] });
    s3Mock.on(ListObjectsV2Command).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
    await request(`/scenes/${SCENE}`, { method: "DELETE" });
    expect(ddbMock.commandCalls(DeleteCommand).map((c) => c.args[0].input)).toEqual([
      { TableName: "scenes", Key: { sceneId: SCENE } },
      { TableName: "shares", Key: { sceneId: SCENE, userId: "bob" } },
    ]);
  });
});

describe("sharing", () => {
  const asMember = () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ ownerEmail: "alice@example.com" }) });
    ddbMock.on(GetCommand, { TableName: "shares" }).resolves({ Item: share("bob", "bob@example.com") });
  };

  it("shares a scene with the user who has the email, and records the owner's email", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    const res = await request(`/scenes/${SCENE}/shares`, { method: "POST", body: { email: " bob@example.com " } });
    expect(res.status).toBe(201);
    expect((await res.json()).member).toEqual({ userId: "bob", email: "bob@example.com" });
    expect(ddbMock.commandCalls(PutCommand)[0].args[0].input).toMatchObject({
      TableName: "shares",
      Item: { sceneId: SCENE, userId: "bob", email: "bob@example.com" },
    });
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues).toEqual({
      ":e": "alice@example.com",
    });
  });

  it.each([
    ["an unknown email", "carol@example.com", 404],
    ["a malformed email", 'bob"@example.com', 400],
    ["the owner", "alice@example.com", 400],
  ])("refuses to share with %s", async (_name, email, status) => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    expect((await request(`/scenes/${SCENE}/shares`, { method: "POST", body: { email } })).status).toBe(status);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("lets a member see the scene, with the owner and the members", async () => {
    asMember();
    ddbMock.on(QueryCommand, { TableName: "shares" }).resolves({ Items: [share("bob", "bob@example.com")] });
    const body = await (await request(`/scenes/${SCENE}`, { user: "bob" })).json();
    expect(body.scene).toMatchObject({ role: "member", ownerEmail: "alice@example.com" });
    expect(body.members).toEqual([{ userId: "bob", email: "bob@example.com" }]);
    expect(body.sogUrl).toContain("scene.sog");
  });

  it("keeps renaming, deleting and sharing to the owner", async () => {
    asMember();
    for (const [method, path, body] of [
      ["PATCH", "", { title: "x" }],
      ["DELETE", ""],
      ["POST", "/shares", { email: "alice@example.com" }],
      ["DELETE", "/shares/carol"],
    ]) {
      expect((await request(`/scenes/${SCENE}${path}`, { user: "bob", method, body })).status).toBe(403);
    }
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("lets a member leave, and the owner remove anyone", async () => {
    asMember();
    ddbMock.on(DeleteCommand).resolves({});
    expect((await request(`/scenes/${SCENE}/shares/bob`, { user: "bob", method: "DELETE" })).status).toBe(204);
    expect((await request(`/scenes/${SCENE}/shares/me`, { user: "bob", method: "DELETE" })).status).toBe(204);
    expect((await request(`/scenes/${SCENE}/shares/carol`, { method: "DELETE" })).status).toBe(204);
    expect(ddbMock.commandCalls(DeleteCommand).map((c) => c.args[0].input.Key.userId)).toEqual(["bob", "bob", "carol"]); // prettier-ignore
  });

  it("lists scenes shared with the caller after their own, newest first, skipping deleted ones", async () => {
    const OTHER = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
    ddbMock
      .on(QueryCommand, { TableName: "scenes" })
      .resolves({ Items: [scene({ ownerId: "bob", createdAt: "2026-12-01" })] });
    ddbMock.on(QueryCommand, { TableName: "shares", IndexName: "byUser" }).resolves({
      Items: [share("bob", "bob@example.com"), { ...share("bob", "bob@example.com"), sceneId: OTHER }],
    });
    ddbMock.on(GetCommand, { TableName: "scenes", Key: { sceneId: SCENE } }).resolves({
      Item: scene({ sceneId: "shared", createdAt: "2026-12-05", ownerEmail: "alice@example.com" }),
    });
    ddbMock.on(GetCommand, { TableName: "scenes", Key: { sceneId: OTHER } }).resolves({});
    const { scenes } = await (await request("/scenes", { user: "bob" })).json();
    expect(scenes.map((s) => [s.sceneId, s.role, s.ownerEmail])).toEqual([
      ["shared", "member", "alice@example.com"],
      [SCENE, "owner", undefined],
    ]);
  });
});

describe("collaborative session", () => {
  beforeEach(() => {
    microvmsMock.on(CreateMicrovmAuthTokenCommand).resolves({ authToken: { "X-aws-proxy-auth": "jwe-token" } });
  });

  it("starts a MicroVM for the scene and issues a token for the app port only", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene() });
    ddbMock.on(UpdateCommand).resolves({});
    microvmsMock.on(RunMicrovmCommand).resolves({ microvmId: "mvm-1", endpoint: "mvm-1.example", state: "PENDING" });

    const res = await request(`/scenes/${SCENE}/session`, { method: "POST" });
    const body = await res.json();
    expect(body).toMatchObject({ endpoint: "mvm-1.example", token: "jwe-token", port: 8080 });

    const run = microvmsMock.commandCalls(RunMicrovmCommand)[0].args[0].input;
    const payload = JSON.parse(run.runHookPayload);
    expect(payload).toEqual({
      sceneId: SCENE,
      plyKey: `scenes/${SCENE}/output/scene.ply`,
      bucket: "data",
      table: "scenes",
      region: "ap-northeast-1",
      sessionSecret: expect.any(String),
    });
    // MicroVMが、runフックで受け取った鍵で参加者を確かめられる。
    expect(verifyTicket(body.ticket, payload.sessionSecret)).toEqual({ sub: "alice", email: "alice@example.com" });
    expect(run.idlePolicy).toMatchObject({ autoResumeEnabled: true, maxIdleDurationSeconds: 900 });
    const update = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(update.ConditionExpression).toBe("attribute_not_exists(microvmId)");
    expect(update.ExpressionAttributeValues).toMatchObject({ ":code": "session-1", ":secret": payload.sessionSecret });
    const token = microvmsMock.commandCalls(CreateMicrovmAuthTokenCommand)[0].args[0].input;
    expect(token).toMatchObject({
      microvmIdentifier: "mvm-1",
      expirationInMinutes: 60,
      allowedPorts: [{ port: 8080 }],
    });
  });

  it("reuses a suspended MicroVM and signs with its secret", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ microvmId: "mvm-1", microvmCode: "session-1", sessionSecret: "s1" }) }); // prettier-ignore
    microvmsMock.on(GetMicrovmCommand).resolves({ microvmId: "mvm-1", endpoint: "mvm-1.example", state: "SUSPENDED" });
    const body = await (await request(`/scenes/${SCENE}/session`, { method: "POST" })).json();
    expect(body.endpoint).toBe("mvm-1.example");
    expect(verifyTicket(body.ticket, "s1").email).toBe("alice@example.com");
    expect(microvmsMock.commandCalls(RunMicrovmCommand)).toHaveLength(0);
  });

  it("lets a member join with their own ticket", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ microvmId: "mvm-1", microvmCode: "session-1", sessionSecret: "s1" }) }); // prettier-ignore
    ddbMock.on(GetCommand, { TableName: "shares" }).resolves({ Item: share("bob", "bob@example.com") });
    microvmsMock.on(GetMicrovmCommand).resolves({ microvmId: "mvm-1", endpoint: "mvm-1.example", state: "RUNNING" });
    const body = await (await request(`/scenes/${SCENE}/session`, { user: "bob", method: "POST" })).json();
    expect(verifyTicket(body.ticket, "s1")).toEqual({ sub: "bob", email: "bob@example.com" });
  });

  it("replaces a MicroVM started with older session code", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ microvmId: "mvm-old", microvmCode: "session-0", sessionSecret: "s0" }) }); // prettier-ignore
    ddbMock.on(UpdateCommand).resolves({});
    microvmsMock.on(GetMicrovmCommand).resolves({ microvmId: "mvm-old", state: "SUSPENDED" });
    microvmsMock.on(TerminateMicrovmCommand).resolves({});
    microvmsMock.on(RunMicrovmCommand).resolves({ microvmId: "mvm-2", endpoint: "mvm-2.example" });
    const body = await (await request(`/scenes/${SCENE}/session`, { method: "POST" })).json();
    expect(body.endpoint).toBe("mvm-2.example");
    expect(microvmsMock.commandCalls(TerminateMicrovmCommand)[0].args[0].input.microvmIdentifier).toBe("mvm-old");
  });

  it("replaces a terminated MicroVM", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ microvmId: "mvm-old" }) });
    ddbMock.on(UpdateCommand).resolves({});
    microvmsMock.on(GetMicrovmCommand).resolves({ microvmId: "mvm-old", state: "TERMINATED" });
    microvmsMock.on(RunMicrovmCommand).resolves({ microvmId: "mvm-2", endpoint: "mvm-2.example" });
    await request(`/scenes/${SCENE}/session`, { method: "POST" });
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues).toMatchObject({
      ":new": "mvm-2",
      ":old": "mvm-old",
    });
  });

  it("refuses scenes that are still processing", async () => {
    ddbMock.on(GetCommand, { TableName: "scenes" }).resolves({ Item: scene({ status: "TRAINING" }) });
    expect((await request(`/scenes/${SCENE}/session`, { method: "POST" })).status).toBe(409);
  });
});
