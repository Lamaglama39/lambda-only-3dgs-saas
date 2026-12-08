/** Helpers shared by the viewer and the editing session, kept free of three.js for testing. */

export type Vec3 = [number, number, number];
export type CropOp = { kind: "crop"; min: Vec3; max: Vec3 };
/**
 * Where the viewer starts. "orbit" scenes were captured by walking around a subject and start at the first frame,
 * facing the subject (older scenes without a position are framed from outside); "inside" scenes were captured by
 * turning around on the spot and start at the capture position, facing the first frame.
 */
export type StartView =
  { mode: "orbit"; position?: Vec3; target?: Vec3 } | { mode: "inside"; position: Vec3; target: Vec3 };

/** A crop in the session, with who made it (crops from before sharing have no owner). */
export type SessionOp = CropOp & { by?: string; email?: string };

export type ServerMessage =
  | { type: "state"; ops: SessionOp[]; revision: number; participants: string[] }
  | { type: "saved"; editedSogKey: string; revision: number; by: string }
  | { type: "error"; message: string };

/** Center and half size of an axis-aligned box, which is how Spark's box SDF is sized. */
export function boxToSdf(op: { min: Vec3; max: Vec3 }): { center: Vec3; halfSize: Vec3 } {
  const center = op.min.map((v, i) => (v + op.max[i]) / 2) as Vec3;
  const halfSize = op.min.map((v, i) => (op.max[i] - v) / 2) as Vec3;
  return { center, halfSize };
}

/** Per-axis range that leaves out the given fraction of points at each end. */
export function coreBox(axes: Float32Array[], tail = 0.01): { min: Vec3; max: Vec3 } {
  const sorted = axes.map((values) => values.slice().sort());
  const at = (values: Float32Array, q: number) => values[Math.round((values.length - 1) * q)];
  return { min: sorted.map((v) => at(v, tail)) as Vec3, max: sorted.map((v) => at(v, 1 - tail)) as Vec3 };
}

/** WebSocket subprotocols that carry the MicroVM auth token and target port. */
export function sessionProtocols(token: string, port: number): string[] {
  return ["lambda-microvms", `lambda-microvms.authentication.${token}`, `lambda-microvms.port.${port}`];
}
