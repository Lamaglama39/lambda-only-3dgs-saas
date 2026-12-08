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
  /** "owner" for the caller's own scenes, "member" for scenes shared with them. */
  role: "owner" | "member";
  /** Set once the owner has shared the scene. */
  ownerEmail?: string;
  /** Only in the list. */
  thumbnailUrl?: string | null;
};

/** A user the owner shared the scene with. */
export type Member = { userId: string; email: string };

export type SceneDetail = {
  scene: Scene;
  members: Member[];
  trainingSteps: number;
  startView: StartView;
  needsPreview: boolean;
  sogUrl: string | null;
  editedSogUrl: string | null;
  downloads: { sog: string; ply: string } | null;
};
export type PresignedPost = { url: string; fields: Record<string, string> };
/** Where the editing session runs, the MicroVM token, and the ticket that tells the session who joins. */
export type SessionInfo = { endpoint: string; token: string; port: number; ticket: string };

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
    shareScene: (id: string, email: string) =>
      call<{ member: Member }>(`/scenes/${id}/shares`, { method: "POST", body: JSON.stringify({ email }) }),
    /** Remove a member, or with "me", leave a scene shared with the caller. */
    unshareScene: (id: string, userId: string) => call<null>(`/scenes/${id}/shares/${userId}`, { method: "DELETE" }),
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
