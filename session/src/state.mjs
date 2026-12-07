export const MAX_OPS = 100;

/**
 * Edit history shared by everyone in the session. Each crop keeps only the Gaussians inside its box,
 * so the result of several crops is the intersection of their boxes.
 */
export class EditState {
  constructor(ops = []) {
    this.ops = ops;
    this.revision = 0;
  }

  /**
   * Apply a client message. Returns true when the history changed.
   * @param {{type: string, op?: object}} message
   */
  apply(message) {
    if (message.type === "undo") {
      if (!this.ops.length) return false;
      this.ops.pop();
    } else if (message.type === "op") {
      if (this.ops.length >= MAX_OPS) throw new Error(`at most ${MAX_OPS} operations are allowed`);
      this.ops.push(validateCrop(message.op));
    } else {
      throw new Error(`unknown message type: ${message.type}`);
    }
    this.revision += 1;
    return true;
  }

  boxes() {
    return this.ops.map(({ min, max }) => ({ min, max }));
  }
}

export function validateCrop(op) {
  const isVector = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  if (op?.kind !== "crop" || !isVector(op.min) || !isVector(op.max) || op.min.some((v, i) => v >= op.max[i])) {
    throw new Error("a crop needs min and max corners with min < max on every axis");
  }
  return { kind: "crop", min: [...op.min], max: [...op.max] };
}

export function parseMessage(raw) {
  const message = JSON.parse(raw);
  if (typeof message !== "object" || message === null || typeof message.type !== "string") {
    throw new Error("messages must be JSON objects with a type");
  }
  return message;
}
