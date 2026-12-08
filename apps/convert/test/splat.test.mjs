import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { splatTransform, transformArgs } from "../src/splat.mjs";

const PROPERTIES = [
  "x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2",
  ...Array.from({ length: 45 }, (_, i) => `f_rest_${i}`),
  "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3",
]; // prettier-ignore

/** Write a PLY in the 3DGS layout with Gaussians on a line from x=0 to x=count-1. */
async function writeLinePly(path, count) {
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${PROPERTIES.map((p) => `property float ${p}\n`).join("")}end_header\n`;
  const body = new Float32Array(count * PROPERTIES.length);
  for (let i = 0; i < count; i++) {
    const row = body.subarray(i * PROPERTIES.length);
    row[0] = i;
    row[PROPERTIES.indexOf("opacity")] = 2;
    row.fill(-3, PROPERTIES.indexOf("scale_0"), PROPERTIES.indexOf("scale_2") + 1);
    row[PROPERTIES.indexOf("rot_0")] = 1;
  }
  await writeFile(path, Buffer.concat([Buffer.from(header), Buffer.from(body.buffer)]));
}

async function vertexCount(path) {
  const text = (await readFile(path)).subarray(0, 4096).toString("latin1");
  return Number(/element vertex (\d+)/.exec(text)[1]);
}

describe("transformArgs", () => {
  it("adds one box filter per box before -N and the output", () => {
    const args = transformArgs("in.ply", "out.sog", [{ min: [-1, 0, 0], max: [1, 2, 3] }]);
    expect(args).toEqual(["-w", "-q", "-g", "cpu", "in.ply", "--filter-box=-1,0,0,1,2,3", "-N", "-H", "0", "out.sog"]);
  });
});

describe("splatTransform", () => {
  let dir;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "convert-"));
    await writeLinePly(join(dir, "scene.ply"), 100);
  });

  it("converts PLY to SOG on CPU", async () => {
    await splatTransform(transformArgs(join(dir, "scene.ply"), join(dir, "scene.sog")));
    expect((await stat(join(dir, "scene.sog"))).size).toBeGreaterThan(0);
  }, 60_000);

  it("keeps only the Gaussians inside every box", async () => {
    const boxes = [
      { min: [-0.5, -1, -1], max: [49.5, 1, 1] },
      { min: [9.5, -1, -1], max: [99, 1, 1] },
    ];
    await splatTransform(transformArgs(join(dir, "scene.ply"), join(dir, "cropped.ply"), boxes));
    expect(await vertexCount(join(dir, "cropped.ply"))).toBe(40);
  }, 60_000);
});
