// convert/src/splat.mjsと同じ内容。パッケージごとにイメージを作るため、共有せずに複製している。
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/cli.mjs", import.meta.resolve("@playcanvas/splat-transform")));

/**
 * Build splat-transform arguments that keep the Gaussians inside every box and drop NaN/Inf values.
 * @param {string} input
 * @param {string} output
 * @param {{min: number[], max: number[]}[]} boxes
 */
export function transformArgs(input, output, boxes = []) {
  return [
    "-w",
    "-q",
    // SOGの圧縮はGPU(WebGPU)を使おうとするが、LambdaにはないのでCPUを指定する。
    "-g",
    "cpu",
    input,
    // 負の座標が別のオプションと解釈されないように、値を=でつなぐ。
    ...boxes.map((box) => `--filter-box=${[...box.min, ...box.max].join(",")}`),
    "-N",
    // shortcut: SOGの球面調和(SH)の圧縮はCPUだと30万点で15分を超えるため、SHを落として色を視点によらず一定にする。
    // 学習もSHを使わない(trainer.pyのsh_degree)。SHを戻すときは、GPUで変換するか-H 1(手元で約1分)にし、sh_degreeも上げる。
    // -Nより前に置くと、すべてのGaussianが消える。
    "-H",
    "0",
    output,
  ];
}

export async function splatTransform(args) {
  await run(process.execPath, [cli, ...args], { maxBuffer: 16 * 1024 * 1024 });
}
