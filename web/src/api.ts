import type { StartView } from "./edits";

export type SceneStatus =
  "UPLOADING" | "QUEUED" | "EXTRACTING" | "SFM" | "TRAINING" | "CONVERTING" | "READY" | "FAILED";

export type Scene = {
  sceneId: string;
  title: string;
  /** Whether everything but the subject was cut out (chosen at upload). */
  cutout?: boolean;
  status: SceneStatus;
  progress?: number;
  error?: string;
  frameCount?: number;
  createdAt: string;
  uploadedAt?: string;
  completedAt?: string;
  updatedAt: string;
  /** Only in the list. */
  thumbnailUrl?: string | null;
};

export type SceneDetail = {
  scene: Scene;
  trainingSteps: number;
  startView: StartView;
  needsPreview: boolean;
  sogUrl: string | null;
  editedSogUrl: string | null;
  downloads: { sog: string; ply: string } | null;
};
export type PresignedPost = { url: string; fields: Record<string, string> };
export type SessionInfo = { endpoint: string; token: string; port: number };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createApi(getToken: () => Promise<string | null>) {
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await getToken();
    const res = await fetch(`/api${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    });
    if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).message ?? res.statusText);
    return (res.status === 204 ? null : await res.json()) as T;
  }

  return {
    listScenes: () => call<{ scenes: Scene[] }>("/scenes"),
    createScene: (title: string, cutout: boolean) =>
      call<{ scene: Scene; upload: PresignedPost }>("/scenes", {
        method: "POST",
        body: JSON.stringify({ title, cutout }),
      }),
    getScene: (id: string) => call<SceneDetail>(`/scenes/${id}`),
    updateScene: (id: string, fields: { title: string }) =>
      call<{ scene: Scene }>(`/scenes/${id}`, { method: "PATCH", body: JSON.stringify(fields) }),
    deleteScene: (id: string) => call<null>(`/scenes/${id}`, { method: "DELETE" }),
    startSession: (id: string) => call<SessionInfo>(`/scenes/${id}/session`, { method: "POST" }),
    createPreviewUpload: (id: string) => call<{ upload: PresignedPost }>(`/scenes/${id}/preview`, { method: "POST" }),
    completePreview: (id: string) => call<null>(`/scenes/${id}/preview`, { method: "PUT" }),
  };
}

export type Api = ReturnType<typeof createApi>;

/** Upload the video straight to S3 with the presigned POST. */
export function uploadVideo(upload: PresignedPost, file: File, onProgress: (ratio: number) => void): Promise<void> {
  return uploadToS3(upload, file, file.type || "video/mp4", onProgress);
}

/** Upload a file with a presigned POST. XHR is used because fetch cannot report upload progress. */
export function uploadToS3(
  upload: PresignedPost,
  file: Blob,
  contentType: string,
  onProgress: (ratio: number) => void = () => {},
): Promise<void> {
  const form = new FormData();
  Object.entries(upload.fields).forEach(([key, value]) => form.append(key, value));
  form.append("Content-Type", contentType);
  // S3はfileより後ろのフィールドを無視するので、fileは最後に追加する。
  form.append("file", file);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", upload.url);
    xhr.upload.onprogress = (event) => event.lengthComputable && onProgress(event.loaded / event.total);
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.send(form);
  });
}
