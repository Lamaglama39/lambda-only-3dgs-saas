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
import { createApp } from "../src/app.mjs";

const SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1", credentials }));
const s3 = new S3Client({ region: "ap-northeast-1", credentials });
const microvms = new LambdaMicrovmsClient({ region: "ap-northeast-1", credentials });
const ddbMock = mockClient(ddb);
const s3Mock = mockClient(s3);
const microvmsMock = mockClient(microvms);

const app = createApp({
  // テストでは、トークンの文字列をそのままユーザーIDとして扱う。
  verifier: { verify: async (token) => (token ? { sub: token } : Promise.reject(new Error("no token"))) },
  ddb,
  s3,
  microvms,
  config: {
    table: "scenes",
    bucket: "data",
    region: "ap-northeast-1",
    microvmImageArn: "arn:aws:lambda:ap-northeast-1:111122223333:microvm-image:session",
    microvmRoleArn: "arn:aws:iam::111122223333:role/session",
    ingressConnectorArn: "ingress",
    egressConnectorArn: "egress",
    sessionPort: "8080",
    trainingSteps: "30000",
  },
});

const request = (path, { user = "alice", method = "GET", body } = {}) =>
  app.request(`/api${path}`, {
    method,
    headers: { ...(user && { authorization: `Bearer ${user}` }), "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });

const scene = (fields = {}) => ({ sceneId: SCENE, ownerId: "alice", title: "desk", status: "READY", sogKey: `scenes/${SCENE}/output/scene.sog`, plyKey: `scenes/${SCENE}/output/scene.ply`, ...fields }); // prettier-ignore

beforeEach(() => {
  ddbMock.reset();
  s3Mock.reset();
  microvmsMock.reset();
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
    ddbMock.on(QueryCommand).resolves({ Items: [scene()] });
    const res = await request("/scenes");
    expect((await res.json()).scenes[0].sceneId).toBe(SCENE);
    expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
      IndexName: "byOwner",
      ExpressionAttributeValues: { ":o": "alice" },
    });
  });

  it("returns a signed URL for a ready scene", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene() });
    const body = await (await request(`/scenes/${SCENE}`)).json();
    expect(body.trainingSteps).toBe(30000);
    expect(body.sogUrl).toContain(`scenes/${SCENE}/output/scene.sog`);
    expect(body.sogUrl).toContain("X-Amz-Signature");
    expect(body.scene).not.toHaveProperty("sogKey");
  });

  it("returns download URLs that save under the scene title", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: scene({ title: "机(1)", editedSogKey: `scenes/${SCENE}/output/edited.sog` }) });
    const { downloads } = await (await request(`/scenes/${SCENE}`)).json();
    const disposition = (url) => new URL(url).searchParams.get("response-content-disposition");
    expect(downloads.sog).toContain(`scenes/${SCENE}/output/edited.sog`);
    expect(disposition(downloads.sog)).toBe("attachment; filename*=UTF-8''%E6%9C%BA%281%29.sog");
    expect(downloads.ply).toContain(`scenes/${SCENE}/output/scene.ply`);
  });

  it("hides other users' scenes from every scene endpoint", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene() });
    for (const [method, path] of [
      ["GET", ""],
      ["PATCH", ""],
      ["DELETE", ""],
      ["POST", "/session"],
    ]) {
      const body = method === "PATCH" ? { title: "x" } : undefined;
      const res = await request(`/scenes/${SCENE}${path}`, { user: "bob", method, body });
      expect(res.status).toBe(404);
    }
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("lists the caller's scenes with thumbnails and timestamps", async () => {
    const thumbnailKey = `scenes/${SCENE}/output/thumbnail.jpg`;
    ddbMock.on(QueryCommand).resolves({ Items: [scene({ thumbnailKey, uploadedAt: "u", completedAt: "c" }), scene()] });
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
    ddbMock.on(GetCommand).resolves({ Item: scene() });
    expect((await (await request(`/scenes/${SCENE}`)).json()).startView).toEqual({ mode: "orbit" });
    const inside = { mode: "inside", position: [1, 0, 2], target: [2, 0, 2] };
    ddbMock.on(GetCommand).resolves({ Item: scene({ startView: JSON.stringify(inside) }) });
    expect((await (await request(`/scenes/${SCENE}`)).json()).startView).toEqual(inside);
  });

  it("asks for a preview until one exists for the scene being shown", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene() });
    expect((await (await request(`/scenes/${SCENE}`)).json()).needsPreview).toBe(true);
    ddbMock.on(GetCommand).resolves({ Item: scene({ previewSource: `scenes/${SCENE}/output/scene.sog` }) });
    expect((await (await request(`/scenes/${SCENE}`)).json()).needsPreview).toBe(false);
    // 切り抜いて保存すると、表示するシーンが変わるので撮り直す。
    ddbMock.on(GetCommand).resolves({
      Item: scene({
        previewSource: `scenes/${SCENE}/output/scene.sog`,
        editedSogKey: `scenes/${SCENE}/output/edited.sog`,
      }),
    });
    expect((await (await request(`/scenes/${SCENE}`)).json()).needsPreview).toBe(true);
  });

  it("issues a preview upload and records it once the image is in S3", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene() });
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
    ddbMock.on(QueryCommand).resolves({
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
    ddbMock.on(GetCommand).resolves({ Item: scene() });
    ddbMock.on(UpdateCommand).resolves({ Attributes: scene({ title: "机" }) });
    const res = await request(`/scenes/${SCENE}`, { method: "PATCH", body: { title: "  机 ", shared: true } });
    expect((await res.json()).scene.title).toBe("机");
    const values = ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues;
    expect(values[":title"]).toBe("机");
    expect(values).not.toHaveProperty(":shared");
  });

  it("deletes the objects, the MicroVM and the item", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene({ microvmId: "mvm-1" }) });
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
});

describe("collaborative session", () => {
  beforeEach(() => {
    microvmsMock.on(CreateMicrovmAuthTokenCommand).resolves({ authToken: { "X-aws-proxy-auth": "jwe-token" } });
  });

  it("starts a MicroVM for the scene and issues a token for the app port only", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene() });
    ddbMock.on(UpdateCommand).resolves({});
    microvmsMock.on(RunMicrovmCommand).resolves({ microvmId: "mvm-1", endpoint: "mvm-1.example", state: "PENDING" });

    const res = await request(`/scenes/${SCENE}/session`, { method: "POST" });
    expect(await res.json()).toEqual({ endpoint: "mvm-1.example", token: "jwe-token", port: 8080 });

    const run = microvmsMock.commandCalls(RunMicrovmCommand)[0].args[0].input;
    expect(JSON.parse(run.runHookPayload)).toEqual({
      sceneId: SCENE,
      plyKey: `scenes/${SCENE}/output/scene.ply`,
      bucket: "data",
      table: "scenes",
      region: "ap-northeast-1",
    });
    expect(run.idlePolicy).toMatchObject({ autoResumeEnabled: true, maxIdleDurationSeconds: 900 });
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ConditionExpression).toBe(
      "attribute_not_exists(microvmId)",
    );
    const token = microvmsMock.commandCalls(CreateMicrovmAuthTokenCommand)[0].args[0].input;
    expect(token).toMatchObject({
      microvmIdentifier: "mvm-1",
      expirationInMinutes: 60,
      allowedPorts: [{ port: 8080 }],
    });
  });

  it("reuses a suspended MicroVM", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene({ microvmId: "mvm-1" }) });
    microvmsMock.on(GetMicrovmCommand).resolves({ microvmId: "mvm-1", endpoint: "mvm-1.example", state: "SUSPENDED" });
    const res = await request(`/scenes/${SCENE}/session`, { method: "POST" });
    expect((await res.json()).endpoint).toBe("mvm-1.example");
    expect(microvmsMock.commandCalls(RunMicrovmCommand)).toHaveLength(0);
  });

  it("replaces a terminated MicroVM", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene({ microvmId: "mvm-old" }) });
    ddbMock.on(UpdateCommand).resolves({});
    microvmsMock.on(GetMicrovmCommand).resolves({ microvmId: "mvm-old", state: "TERMINATED" });
    microvmsMock.on(RunMicrovmCommand).resolves({ microvmId: "mvm-2", endpoint: "mvm-2.example" });
    await request(`/scenes/${SCENE}/session`, { method: "POST" });
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues).toEqual({
      ":new": "mvm-2",
      ":old": "mvm-old",
    });
  });

  it("refuses scenes that are still processing", async () => {
    ddbMock.on(GetCommand).resolves({ Item: scene({ status: "TRAINING" }) });
    expect((await request(`/scenes/${SCENE}/session`, { method: "POST" })).status).toBe(409);
  });
});
