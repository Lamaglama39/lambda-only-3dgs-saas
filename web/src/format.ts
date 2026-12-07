/** Wording and formatting for scene states, kept free of the DOM for testing. */

export const STATUS_LABELS: Record<string, string> = {
  UPLOADING: "アップロード待ち",
  QUEUED: "処理待ち",
  EXTRACTING: "フレームを抽出中",
  SFM: "カメラ位置を推定中",
  TRAINING: "3Dシーンを生成中",
  CONVERTING: "表示用に変換中",
  READY: "完了",
  FAILED: "失敗",
};

/** The pipeline stages in the order they run, with what is happening during each. */
export const PIPELINE_STEPS = [
  { status: "EXTRACTING", label: "フレームの抽出", hint: "動画からブレの少ないフレームを選んでいます" },
  { status: "SFM", label: "カメラ位置の推定", hint: "フレームごとのカメラの位置を求めています。数分かかります" },
  { status: "TRAINING", label: "3Dシーンの生成", hint: "GPUの起動中か、ほかのシーンの生成の順番待ちです" },
  { status: "CONVERTING", label: "表示用の変換", hint: "ブラウザで表示できる形式にしています" },
] as const;

export type StepState = "done" | "current" | "pending";

/** State of each pipeline stage for a scene status. */
export function stepStates(status: string): StepState[] {
  if (status === "READY") return PIPELINE_STEPS.map(() => "done");
  const current = PIPELINE_STEPS.findIndex((step) => step.status === status);
  return PIPELINE_STEPS.map((_, i) => (current < 0 || i > current ? "pending" : i < current ? "done" : "current"));
}

/** "45秒", "29分" or "1時間5分". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

const dateFormat = new Intl.DateTimeFormat("ja-JP", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatDate(iso: string | undefined): string {
  return iso ? dateFormat.format(new Date(iso)) : "—";
}

/** What the user can do about a pipeline failure, based on the error the pipeline recorded. */
export function failureHint(error = ""): string {
  if (/must be \d+-\d+ seconds/.test(error)) return "動画の長さを5〜180秒にして、もう一度アップロードしてください。";
  if (/could not be read|too few frames/.test(error))
    return "動画を読み込めませんでした。スマホのカメラで撮ったMP4やMOVの動画を選んでください。";
  if (/camera poses|images were registered/.test(error))
    return "カメラの位置を推定できませんでした。被写体の周りをゆっくり一周するように撮り直してください。";
  if (/timed out/i.test(error)) return "3Dシーンの生成が時間内に終わりませんでした。もう一度アップロードしてください。";
  return "処理の途中でエラーが起きました。もう一度アップロードしてください。";
}
