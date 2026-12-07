import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createServers } from "./servers.mjs";
import { splatTransform } from "./splat.mjs";

const opsKey = (sceneId) => `scenes/${sceneId}/output/session-ops.json`;

/** Storage for the bucket, table and region given in the run hook payload. */
function createStorage({ bucket, table, region }) {
  // SDKのクライアントは、MicroVMの起動や再開のあとに認証情報と接続を作り直すため、使うたびに作る。
  const s3 = () => new S3Client({ region });
  const ddb = () => new DynamoDBClient({ region });
  return {
    async loadOps(sceneId) {
      try {
        const object = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: opsKey(sceneId) }));
        return JSON.parse(await object.Body.transformToString());
      } catch (error) {
        if (error.name === "NoSuchKey") return [];
        throw error;
      }
    },
    async saveOps(sceneId, ops) {
      await s3().send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: opsKey(sceneId),
          Body: JSON.stringify(ops),
          ContentType: "application/json",
        }),
      );
    },
    async downloadPly(plyKey, path) {
      const object = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: plyKey }));
      await pipeline(object.Body, createWriteStream(path));
    },
    async uploadEdited(sceneId, path) {
      const key = `scenes/${sceneId}/output/edited.sog`;
      await s3().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: createReadStream(path) }));
      await ddb().send(
        new UpdateItemCommand({
          TableName: table,
          Key: { sceneId: { S: sceneId } },
          UpdateExpression: "SET editedSogKey = :k, updatedAt = :u",
          ConditionExpression: "attribute_exists(sceneId)",
          ExpressionAttributeValues: { ":k": { S: key }, ":u": { S: new Date().toISOString() } },
        }),
      );
      return key;
    },
  };
}

const { app, hooks } = createServers({ createStorage, splatTransform, workDir: "/tmp/scene" });
app.listen(Number(process.env.APP_PORT ?? 8080), () => console.log("app listening"));
hooks.listen(Number(process.env.HOOK_PORT ?? 9000), () => console.log("hooks listening"));
