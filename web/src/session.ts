import type { SessionInfo } from "./api";
import { sessionProtocols, type CropOp, type ServerMessage } from "./edits";

/** WebSocket connection to the scene's MicroVM. */
export class EditSession {
  private socket: WebSocket;

  constructor(info: SessionInfo, onMessage: (message: ServerMessage) => void, onClose: () => void) {
    this.socket = new WebSocket(`wss://${info.endpoint}/`, sessionProtocols(info.token, info.port));
    // MicroVMのトークンはだれが接続したかを含まないので、APIが署名した参加者の証明を最初に送る。
    this.socket.onopen = () => this.send({ type: "join", ticket: info.ticket });
    this.socket.onmessage = (event) => onMessage(JSON.parse(event.data));
    this.socket.onclose = onClose;
  }

  crop(op: CropOp): void {
    this.send({ type: "op", op });
  }

  undo(): void {
    this.send({ type: "undo" });
  }

  save(): void {
    this.send({ type: "save" });
  }

  close(): void {
    this.socket.close();
  }

  private send(message: object): void {
    this.socket.send(JSON.stringify(message));
  }
}
