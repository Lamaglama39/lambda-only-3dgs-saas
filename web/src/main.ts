import "./style.css";
import { accessToken, handleCallback, login, logout, type AuthConfig } from "./auth";
import {
  ApiError,
  createApi,
  uploadToS3,
  uploadVideo,
  type Api,
  type Member,
  type Scene,
  type SceneDetail,
} from "./api";
import type { ServerMessage, Vec3 } from "./edits";
import { PIPELINE_STEPS, STATUS_LABELS, failureHint, formatDate, formatDuration, stepStates } from "./format";
import { EditSession } from "./session";
import { Viewer } from "./viewer";

const app = document.getElementById("app")!;
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
let cleanup: (() => void) | null = null;

/** Create an element. Text children are set with textContent, so user input is never parsed as HTML. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isFinal = (status: string) => status === "READY" || status === "FAILED";

async function main(): Promise<void> {
  const config: AuthConfig = await (await fetch("/config.json")).json();
  await handleCallback(config);
  if (!(await accessToken(config))) {
    await login(config);
    return;
  }
  const api = createApi(() => accessToken(config));
  const logoutButton = document.getElementById("logout")!;
  logoutButton.hidden = false;
  logoutButton.onclick = () => logout(config);

  const route = () => {
    cleanup?.();
    cleanup = null;
    const match = /^#\/scenes\/([0-9a-f-]{36})$/.exec(location.hash);
    (match ? showScene(api, match[1]) : showList(api)).catch(showError);
  };
  addEventListener("hashchange", route);
  route();
}

function showError(error: unknown): void {
  app.replaceChildren(
    el("p", { className: "error" }, message(error)),
    el("a", { href: "#/", className: "crumb" }, "シーン一覧へ戻る"),
  );
}

function stateBadge(status: string): HTMLElement {
  const kind = status === "READY" ? "ready" : status === "FAILED" ? "failed" : "processing";
  return el("span", { className: `state ${kind}` }, STATUS_LABELS[status] ?? status);
}

// 一覧

async function showList(api: Api): Promise<void> {
  document.title = "Lambda Splat";
  const library = el("section");
  app.replaceChildren(
    el(
      "section",
      { className: "intake" },
      el(
        "div",
        {},
        el("h1", {}, "動画から3Dシーンをつくる"),
        el(
          "p",
          { className: "lead" },
          "被写体の周りをゆっくり一周して撮った動画をアップロードすると、30分ほどで、どの角度からも見られる3Dシーンになります。",
        ),
      ),
      uploadForm(api),
    ),
    library,
  );

  let timer: number | undefined;
  cleanup = () => clearTimeout(timer);
  const refresh = async () => {
    const { scenes } = await api.listScenes();
    renderLibrary(library, scenes);
    // 処理中のシーンがあるあいだは、状態を取り直す。
    if (scenes.some((scene) => !isFinal(scene.status))) {
      timer = window.setTimeout(() => refresh().catch(showError), 10_000);
    }
  };
  await refresh();
}

function uploadForm(api: Api): HTMLFormElement {
  const fileInput = el("input", { type: "file", accept: "video/*", id: "video", className: "visually-hidden" });
  const pickTitle = el("strong", {}, "動画をここにドロップ");
  const pickHint = el("span", {}, "またはクリックしてファイルを選ぶ(5〜180秒、500MBまで)");
  const pick = el(
    "label",
    { className: "pick", htmlFor: "video" },
    el("img", { src: "/favicon.svg", alt: "" }),
    el("div", {}, pickTitle, pickHint),
  );
  const title = el("input", {
    className: "input",
    name: "title",
    placeholder: "シーンの名前",
    required: true,
    maxLength: 100,
    ariaLabel: "シーンの名前",
  });
  const cutout = el("input", { type: "checkbox", name: "cutout" });
  const cutoutLabel = el(
    "label",
    { className: "check" },
    cutout,
    el(
      "span",
      {},
      el("strong", {}, "背景を消して物体だけにする"),
      "カメラを固定して物体を回した動画(ろくろ撮影)は選んでください。周りの景色は消えます",
    ),
  );
  const submit = el("button", { className: "button primary", type: "submit", disabled: true }, "アップロード");
  const bar = el("span");
  const progress = el("div", { className: "progress", hidden: true }, bar);
  const status = el("p", { className: "hint", role: "status" });
  const form = el(
    "form",
    { className: "dropzone" },
    fileInput,
    pick,
    cutoutLabel,
    el("div", { className: "row" }, title, submit),
    progress,
    status,
  );

  let video: File | null = null;
  const choose = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("video/")) {
      status.textContent = "動画のファイルを選んでください。";
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      status.textContent = "動画は500MB以下にしてください。";
      return;
    }
    video = file;
    pickTitle.textContent = file.name;
    pickHint.textContent = `${(file.size / 1024 / 1024).toFixed(1)}MB。ほかの動画にするときは、もう一度選んでください`;
    if (!title.value) title.value = file.name.replace(/\.[^.]+$/, "");
    submit.disabled = false;
    status.textContent = "";
  };
  fileInput.onchange = () => choose(fileInput.files?.[0]);
  form.ondragover = (event) => {
    event.preventDefault();
    form.classList.add("dragging");
  };
  form.ondragleave = () => form.classList.remove("dragging");
  form.ondrop = (event) => {
    event.preventDefault();
    form.classList.remove("dragging");
    choose(event.dataTransfer?.files[0]);
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!video) return;
    submit.disabled = true;
    progress.hidden = false;
    try {
      const { scene, upload } = await api.createScene(title.value, cutout.checked);
      await uploadVideo(upload, video, (ratio) => {
        bar.style.width = `${Math.round(ratio * 100)}%`;
        status.textContent = `アップロード中 ${Math.round(ratio * 100)}%`;
      });
      location.hash = `#/scenes/${scene.sceneId}`;
    } catch (error) {
      status.textContent = `アップロードできませんでした。${message(error)}`;
      submit.disabled = false;
      progress.hidden = true;
    }
  };
  return form;
}

function renderLibrary(container: HTMLElement, scenes: Scene[]): void {
  const head = el(
    "div",
    { className: "library-head" },
    el("h2", {}, "シーン"),
    el("span", {}, scenes.length ? `${scenes.length}件` : ""),
  );
  if (!scenes.length) {
    container.replaceChildren(
      head,
      el("p", { className: "empty" }, "動画をアップロードすると、ここにシーンが並びます。"),
    );
    return;
  }
  container.replaceChildren(head, el("ul", { className: "grid" }, ...scenes.map((scene) => el("li", {}, tile(scene)))));
}

function tile(scene: Scene): HTMLAnchorElement {
  const thumb = el(
    "div",
    { className: "thumb" },
    scene.thumbnailUrl
      ? el("img", { className: "photo", src: scene.thumbnailUrl, alt: "", loading: "lazy" })
      : el("img", { className: "mark", src: "/favicon.svg", alt: "" }),
  );
  if (scene.status !== "READY") thumb.append(stateBadge(scene.status));
  const meta =
    scene.status === "READY"
      ? `${formatDate(scene.completedAt ?? scene.updatedAt)}に完了`
      : `${formatDate(scene.uploadedAt ?? scene.createdAt)}にアップロード`;
  const tile = el(
    "a",
    { className: "tile", href: `#/scenes/${scene.sceneId}` },
    thumb,
    el("h3", {}, scene.title),
    el("p", { className: "meta" }, meta),
  );
  if (scene.role === "member")
    tile.append(el("p", { className: "meta" }, `${scene.ownerEmail ?? "ほかのユーザー"}が共有`));
  return tile;
}

// シーン

async function showScene(api: Api, id: string): Promise<void> {
  const heading = el("h1");
  const renameButton = el("button", { className: "button ghost", type: "button" }, "名前を変更");
  const head = el("div", { className: "scene-head" }, heading, renameButton);
  const stage = el("div", { className: "stage" });
  const panel = el("aside", { className: "panel" });
  const deleteDialog = confirmDialog(
    "このシーンを削除しますか？",
    "動画、3Dシーン、切り抜いた結果がすべて削除されます。共有した相手も見られなくなります。元には戻せません。",
    "削除する",
    async () => {
      await api.deleteScene(id);
      location.hash = "#/";
    },
  );
  const leaveDialog = confirmDialog(
    "このシーンの共有から外れますか？",
    "一覧に出なくなり、開けなくなります。もう一度見るには、所有者に共有してもらう必要があります。",
    "共有から外れる",
    async () => {
      await api.unshareScene(id, "me");
      location.hash = "#/";
    },
  );
  app.replaceChildren(
    el("a", { className: "crumb", href: "#/" }, "シーン一覧へ戻る"),
    head,
    el("div", { className: "scene-layout" }, stage, panel),
    deleteDialog,
    leaveDialog,
  );

  let detail: SceneDetail;
  let viewer: Viewer | null = null;
  let session: EditSession | null = null;
  let timer: number | undefined;
  cleanup = () => {
    clearTimeout(timer);
    session?.close();
    viewer?.dispose();
  };

  const refresh = async () => {
    detail = await api.getScene(id);
    const { scene } = detail;
    heading.textContent = scene.title;
    document.title = `${scene.title} | Lambda Splat`;
    // 名前の変更、削除、共有の管理は所有者だけができる。
    renameButton.hidden = scene.role !== "owner";
    if (scene.status === "READY") {
      if (!viewer) {
        const canvas = el("div", { className: "viewer" });
        const reset = el(
          "button",
          { className: "button secondary", type: "button", onclick: () => viewer?.resetView() },
          "視点を戻す",
        );
        stage.replaceChildren(
          canvas,
          el(
            "div",
            { className: "overlay" },
            el(
              "span",
              {},
              detail.startView.mode === "inside"
                ? "ドラッグで見回す、右ドラッグで前後左右に移動"
                : "ドラッグで回転、右ドラッグで移動、ホイールで拡大・縮小",
            ),
            reset,
          ),
        );
        viewer = new Viewer(canvas, detail.startView);
        await viewer.load(detail.editedSogUrl ?? detail.sogUrl!);
        savePreview();
      }
    } else if (scene.status === "FAILED") {
      stage.replaceChildren(failedView(scene));
    } else {
      stage.replaceChildren(processingView(detail));
      // 処理中は5秒ごとに進捗を取り直す。
      timer = window.setTimeout(() => refresh().catch(showError), 5_000);
    }
    renderPanel();
  };

  function renderPanel(): void {
    const { scene } = detail;
    const children: Node[] = [el("h2", {}, "詳細"), facts(scene)];
    if (scene.status === "READY") {
      const onEditFailed = (error: unknown) => {
        renderPanel();
        panel.prepend(el("p", { className: "error" }, `編集を始められませんでした。${message(error)}`));
      };
      children.push(
        el("div", { className: "divider" }),
        el(
          "button",
          { className: "button primary", type: "button", onclick: () => startEditing().catch(onEditFailed) },
          "切り抜きを編集",
        ),
      );
      if (detail.downloads) {
        children.push(
          el(
            "div",
            { className: "stack downloads" },
            el("h2", {}, "ダウンロード"),
            el("a", { href: detail.downloads.sog }, "表示中のシーン", el("span", {}, ".sog")),
            el("a", { href: detail.downloads.ply }, "切り抜く前の元データ", el("span", {}, ".ply")),
            el("p", { className: "hint" }, ".plyは色の見え方の情報も含み、SuperSplatなどほかのツールで開けます。"),
          ),
        );
      }
    }
    children.push(el("div", { className: "divider" }));
    if (scene.role === "owner") {
      children.push(
        sharePanel(),
        el("div", { className: "divider" }),
        el(
          "button",
          { className: "button danger", type: "button", onclick: () => deleteDialog.showModal() },
          "シーンを削除",
        ),
      );
    } else {
      children.push(
        el(
          "button",
          { className: "button danger", type: "button", onclick: () => leaveDialog.showModal() },
          "共有から外れる",
        ),
      );
    }
    panel.replaceChildren(...children);
  }

  /** The owner's list of members, with a form to share with another user by email. */
  function sharePanel(): HTMLElement {
    const input = el("input", {
      className: "input",
      type: "email",
      placeholder: "メールアドレス",
      required: true,
      maxLength: 254,
      ariaLabel: "共有する相手のメールアドレス",
    });
    const status = el("p", { className: "hint", role: "status" });
    const form = el(
      "form",
      { className: "share-form" },
      input,
      el("button", { className: "button secondary", type: "submit" }, "共有"),
    );
    form.onsubmit = async (event) => {
      event.preventDefault();
      try {
        const { member } = await api.shareScene(id, input.value);
        if (!detail.members.some((m) => m.userId === member.userId)) detail.members.push(member);
        renderPanel();
      } catch (error) {
        status.textContent = shareFailure(error);
      }
    };
    const remove = async (member: Member) => {
      try {
        await api.unshareScene(id, member.userId);
        detail.members = detail.members.filter((m) => m.userId !== member.userId);
        renderPanel();
      } catch (error) {
        status.textContent = `共有を外せませんでした。${message(error)}`;
      }
    };
    const members = detail.members.map((member) =>
      el(
        "li",
        {},
        el("span", {}, member.email),
        el("button", { className: "button ghost", type: "button", onclick: () => remove(member) }, "外す"),
      ),
    );
    return el(
      "div",
      { className: "stack" },
      el("h2", {}, "共有"),
      el("p", { className: "hint" }, "共有した相手は、このシーンを見て、切り抜きを一緒に編集できます。"),
      ...(members.length ? [el("ul", { className: "members" }, ...members)] : []),
      form,
      status,
    );
  }

  async function startEditing(): Promise<void> {
    panel.replaceChildren(el("h2", {}, "切り抜き"), el("p", { className: "hint" }, "編集の準備をしています。"));
    const info = await api.startSession(id);
    // 元に戻せるように、編集中は切り抜く前のシーンを表示する。
    const bounds = await viewer!.load(detail.sogUrl!);
    const inputs = (["min", "max"] as const).map((corner) =>
      (["X", "Y", "Z"] as const).map((axis, i) =>
        el("input", {
          className: "input",
          type: "number",
          step: "0.1",
          value: (corner === "min" ? bounds.min : bounds.max).getComponent(i).toFixed(2),
          ariaLabel: `${corner === "min" ? "最小" : "最大"} ${axis}`,
        }),
      ),
    );
    const box = (): { min: Vec3; max: Vec3 } => ({
      min: inputs[0].map((input) => Number(input.value)) as Vec3,
      max: inputs[1].map((input) => Number(input.value)) as Vec3,
    });
    inputs.flat().forEach((input) => (input.oninput = () => viewer!.setPreview(box())));
    viewer!.setPreview(box());

    const participants = el("p", { className: "session-note" });
    const note = el("p", { className: "session-note" });
    const status = el("p", { className: "session-note", role: "status" });
    const onMessage = (msg: ServerMessage) => {
      status.className = msg.type === "error" ? "session-note error" : "session-note";
      if (msg.type === "state") {
        viewer!.setCrops(msg.ops);
        // だれの切り抜きかを人ごとの件数で出す。共有する前の切り抜きには持ち主がない。
        const counts = new Map<string, number>();
        for (const op of msg.ops) {
          const who = op.email ?? "以前の編集";
          counts.set(who, (counts.get(who) ?? 0) + 1);
        }
        const byWhom = [...counts].map(([who, count]) => `${who} ${count}件`).join("、");
        participants.textContent = `参加中：${msg.participants.join("、")}`;
        note.textContent = `切り抜き：${msg.ops.length}件${byWhom ? `(${byWhom})` : ""}`;
      } else if (msg.type === "saved") {
        status.textContent = `${msg.by}が保存しました。編集を終えると、シーンとダウンロードに反映されます。`;
      } else {
        status.textContent = msg.message;
      }
    };
    session = new EditSession(info, onMessage, () => {
      status.textContent = "編集の接続が切れました。「編集を終える」を押してから、もう一度始めてください。";
    });
    const finish = async () => {
      session?.close();
      session = null;
      viewer!.setPreview(null);
      viewer!.setCrops([]);
      detail = await api.getScene(id);
      await viewer!.load(detail.editedSogUrl ?? detail.sogUrl!);
      renderPanel();
      savePreview();
    };
    const button = (className: string, label: string, onclick: () => void) =>
      el("button", { className: `button ${className}`, type: "button", onclick }, label);
    panel.replaceChildren(
      el("h2", {}, "切り抜き"),
      el("p", { className: "hint" }, "残したい範囲を座標で指定します。黄色の箱がプレビューです。"),
      el(
        "div",
        { className: "crop-grid" },
        el("span"),
        ...["X", "Y", "Z"].map((axis) => el("span", { className: "axis" }, axis)),
        el("span", {}, "最小"),
        ...inputs[0],
        el("span", {}, "最大"),
        ...inputs[1],
      ),
      el(
        "div",
        { className: "row-buttons" },
        button("primary", "切り抜く", () => session?.crop({ kind: "crop", ...box() })),
        button("secondary", "自分の操作を元に戻す", () => session?.undo()),
        button("secondary", "保存", () => session?.save()),
      ),
      participants,
      note,
      status,
      el("div", { className: "divider" }),
      button("ghost", "編集を終える", () => finish().catch(showError)),
    );
  }

  /** Send the first view as the scene's thumbnail when the scene does not have one for what is shown. */
  function savePreview(): void {
    if (!detail.needsPreview) return;
    // Sparkは読み込んだ後に描く順番を並べ替えるので、少し待ってから写す。その間に視点を動かされたら、次の表示まで待つ。
    // 裏のタブでは描画が止まり、何も写っていない画像が保存されていたので、実際に描いたフレームが溜まるまで待ち直す。
    timer = window.setTimeout(async () => {
      if (!viewer || viewer.interacted || session) return;
      if (viewer.framesSinceLoad < 60) return savePreview();
      try {
        const image = await viewer.capture();
        const { upload } = await api.createPreviewUpload(id);
        await uploadToS3(upload, image, "image/jpeg");
        await api.completePreview(id);
        detail.needsPreview = false;
      } catch (error) {
        console.warn("the preview could not be saved", error);
      }
    }, 1_500);
  }

  renameButton.onclick = () => {
    const restore = () => head.replaceChildren(heading, renameButton);
    const input = el("input", {
      className: "input",
      value: detail.scene.title,
      maxLength: 100,
      required: true,
      ariaLabel: "シーンの名前",
    });
    const form = el(
      "form",
      {},
      input,
      el("button", { className: "button primary", type: "submit" }, "保存"),
      el("button", { className: "button ghost", type: "button", onclick: restore }, "キャンセル"),
    );
    form.onsubmit = async (event) => {
      event.preventDefault();
      const { scene } = await api.updateScene(id, { title: input.value });
      detail.scene.title = scene.title;
      heading.textContent = scene.title;
      document.title = `${scene.title} | Lambda Splat`;
      restore();
    };
    // on〜のハンドラーがfalseを返すとイベントが取り消されるので、値を返さない(Escape以外のキーが入力できなかった)。
    input.onkeydown = (event) => {
      if (event.key === "Escape") restore();
    };
    head.replaceChildren(form);
    input.select();
  };

  await refresh();
}

function facts(scene: Scene): HTMLElement {
  const uploaded = scene.uploadedAt ?? scene.createdAt;
  const elapsed = scene.completedAt
    ? formatDuration(Date.parse(scene.completedAt) - Date.parse(uploaded))
    : isFinal(scene.status)
      ? "—"
      : `${formatDuration(Date.now() - Date.parse(uploaded))}経過`;
  const rows: [string, Node | string][] = [
    ["状態", stateBadge(scene.status)],
    ["所有者", scene.role === "owner" ? "自分" : (scene.ownerEmail ?? "—")],
    ["アップロード", formatDate(uploaded)],
    ["完了", formatDate(scene.completedAt)],
    ["処理時間", elapsed],
    ["フレーム", scene.frameCount ? `${scene.frameCount}枚` : "—"],
    ["背景", scene.cutout ? "消す(物体だけ)" : "残す"],
  ];
  return el(
    "dl",
    { className: "facts" },
    ...rows.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]),
  );
}

function processingView({ scene, trainingSteps }: SceneDetail): HTMLElement {
  const states = stepStates(scene.status);
  const steps = PIPELINE_STEPS.map((step, i) => {
    const item = el("li", { className: states[i] }, el("span", {}, step.label));
    if (states[i] !== "current") return item;
    if (step.status === "TRAINING" && scene.progress) {
      const bar = el("span");
      bar.style.width = `${Math.min(100, (scene.progress / trainingSteps) * 100)}%`;
      item.append(
        el(
          "span",
          { className: "detail" },
          `${scene.progress.toLocaleString()} / ${trainingSteps.toLocaleString()}ステップ`,
        ),
        el("div", { className: "progress" }, bar),
      );
    } else {
      item.append(el("span", { className: "detail" }, step.hint));
    }
    return item;
  });
  const waiting =
    scene.status === "UPLOADING"
      ? "動画のアップロードが終わるのを待っています。"
      : scene.status === "QUEUED"
        ? "処理の開始を待っています。"
        : "";
  return el(
    "div",
    { className: "processing-view" },
    el(
      "div",
      { className: "inner" },
      el("div", { className: "splats", ariaHidden: "true" }, el("i"), el("i"), el("i")),
      el("h2", {}, "3Dシーンをつくっています"),
      el("p", { className: "sub" }, `このページを閉じても処理は続きます。完了まで30分ほどかかります。${waiting}`),
      el("ol", { className: "steps" }, ...steps),
    ),
  );
}

function shareFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return "このメールアドレスのユーザーはいません。";
  if (error instanceof ApiError && error.status === 400) {
    return "メールアドレスを確かめてください。所有者自身とは共有できません。";
  }
  return `共有できませんでした。${message(error)}`;
}

function failedView(scene: Scene): HTMLElement {
  return el(
    "div",
    { className: "failed-view" },
    el(
      "div",
      {},
      el("h2", {}, "3Dシーンをつくれませんでした"),
      el("p", {}, failureHint(scene.error)),
      el("details", {}, el("summary", {}, "エラーの詳細"), el("p", {}, scene.error ?? "")),
    ),
  );
}

/** A dialog that asks before an action that cannot be undone from this screen. */
function confirmDialog(title: string, body: string, action: string, onConfirm: () => Promise<void>): HTMLDialogElement {
  const error = el("p", { className: "error" });
  const confirmButton = el("button", { className: "button danger-solid", type: "button" }, action);
  const dialog: HTMLDialogElement = el(
    "dialog",
    {},
    el("h2", {}, title),
    el("p", {}, body),
    error,
    el(
      "div",
      { className: "row-buttons" },
      el("button", { className: "button ghost", type: "button", onclick: () => dialog.close() }, "キャンセル"),
      confirmButton,
    ),
  );
  confirmButton.onclick = async () => {
    confirmButton.disabled = true;
    try {
      await onConfirm();
      dialog.close();
    } catch (failure) {
      error.textContent = `できませんでした。${message(failure)}`;
      confirmButton.disabled = false;
    }
  };
  return dialog;
}

main().catch(showError);
