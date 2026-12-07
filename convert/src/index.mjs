import { mkdir, rm } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { splatTransform, transformArgs } from "./splat.mjs";

const s3 = new S3Client({});

/** Convert scenes/{sceneId}/output/scene.ply to scene.sog for the browser viewer. */
export const handler = async (event) => {
  const { sceneId } = event;
  const bucket = process.env.BUCKET_NAME;
  const prefix = `scenes/${sceneId}/output`;
  const work = `${process.env.WORK_DIR ?? "/tmp"}/${sceneId}`;
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}/scene.ply` }));
    await pipeline(object.Body, createWriteStream(`${work}/scene.ply`));
    await splatTransform(transformArgs(`${work}/scene.ply`, `${work}/scene.sog`));
    const sogKey = `${prefix}/scene.sog`;
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: sogKey,
        Body: createReadStream(`${work}/scene.sog`),
        ContentType: "application/octet-stream",
      }),
    );
    return { sogKey };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};
