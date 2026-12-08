"""Pick sharp frames from the uploaded video and store them as JPEG images."""

import logging
import os
import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import common
import cv2
import numpy as np

logger = logging.getLogger()
logger.setLevel(logging.INFO)

FRAME_TARGET = int(os.environ.get("FRAME_TARGET", "200"))
MAX_LONG_SIDE = 1600
THUMBNAIL_LONG_SIDE = 640
MIN_SECONDS = 5
MAX_SECONDS = 180
GROUP_SIZE = 3
# 物体の切り抜きのモデル(U²-Net)。pipelineのイメージに入れる(Dockerfile)。
CUTOUT_MODEL = os.environ.get("CUTOUT_MODEL", "/opt/u2net.onnx")
CUTOUT_SIZE = 320
CUTOUT_MEAN = np.array([0.485, 0.456, 0.406], np.float32)
CUTOUT_STD = np.array([0.229, 0.224, 0.225], np.float32)


class VideoError(Exception):
    """The video cannot be used for reconstruction."""


def candidate_groups(n_frames: int, target: int) -> list[list[int]]:
    """Split every frame index into up to target consecutive groups of at least GROUP_SIZE frames.

    One frame is kept per group, so a video shorter than GROUP_SIZE * target frames yields fewer frames.
    """
    # 手ぶれしたフレームを避けるため、間引かずにすべてのフレームから選ぶ(30fpsで60秒なら9枚から1枚)。
    n_groups = max(1, min(target, n_frames // GROUP_SIZE))
    return [g.tolist() for g in np.array_split(np.arange(n_frames), n_groups)]


def sharpness(image: np.ndarray) -> float:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def resize_long_side(image: np.ndarray, max_side: int = MAX_LONG_SIDE) -> np.ndarray:
    height, width = image.shape[:2]
    scale = max_side / max(height, width)
    if scale >= 1:
        return image
    return cv2.resize(
        image,
        (round(width * scale), round(height * scale)),
        interpolation=cv2.INTER_AREA,
    )


def cut_out(image: np.ndarray, net) -> tuple[np.ndarray, np.ndarray]:
    """Return the image with everything outside its largest salient region set to black, and its mask (0-255).

    net is an OpenCV DNN network of U^2-Net, which maps a normalized 320x320 RGB image to a saliency map.
    """
    rgb = cv2.cvtColor(
        cv2.resize(image, (CUTOUT_SIZE, CUTOUT_SIZE), interpolation=cv2.INTER_AREA),
        cv2.COLOR_BGR2RGB,
    ).astype(np.float32)
    rgb = (rgb / max(float(rgb.max()), 1e-6) - CUTOUT_MEAN) / CUTOUT_STD
    net.setInput(rgb.transpose(2, 0, 1)[None])
    saliency = net.forward()[0, 0]
    saliency = (saliency - saliency.min()) / max(float(np.ptp(saliency)), 1e-6)
    alpha = cv2.resize(saliency, (image.shape[1], image.shape[0]))
    # 散らかった部屋では、物体のほかに机なども拾った。いちばん大きい領域だけを、ぼけた縁ごと残す。
    # 何も見つからないフレームは真っ黒になり、SfMで登録されずに除かれる。
    regions, labels, stats, _ = cv2.connectedComponentsWithStats(
        (alpha > 0.5).astype(np.uint8)
    )
    largest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA])) if regions > 1 else -1
    keep = cv2.dilate((labels == largest).astype(np.uint8), np.ones((15, 15), np.uint8))
    mask = alpha * keep
    return (image * mask[..., None]).astype(np.uint8), (mask * 255).astype(np.uint8)


def extract_frames(
    video_path: Path,
    out_dir: Path,
    target: int = FRAME_TARGET,
    mask_dir: Path | None = None,
) -> int:
    """Write the sharpest frame of each candidate group to out_dir and return the count.

    With mask_dir, everything but the subject is set to black (for a subject turned in front of a fixed camera),
    and the subject masks are written to mask_dir under the same names.
    """
    # 背景を黒にすると、SfMは物体の特徴点だけでカメラの位置を求める。学習はマスクで背景を見分ける。
    net = cv2.dnn.readNetFromONNX(CUTOUT_MODEL) if mask_dir else None
    capture = cv2.VideoCapture(str(video_path))
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        n_frames = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
        if not capture.isOpened() or fps <= 0 or n_frames <= 0:
            raise VideoError("the video could not be read")
        duration = n_frames / fps
        if duration < MIN_SECONDS or duration > MAX_SECONDS:
            raise VideoError(
                f"the video must be {MIN_SECONDS}-{MAX_SECONDS} seconds long (got {duration:.1f})"
            )

        out_dir.mkdir(parents=True, exist_ok=True)
        if mask_dir:
            mask_dir.mkdir(parents=True, exist_ok=True)
        written = 0
        for members in candidate_groups(n_frames, target):
            best: tuple[float, np.ndarray] | None = None
            for _ in members:
                ok, frame = capture.read()
                if not ok:
                    break
                frame = resize_long_side(frame)
                score = sharpness(frame)
                if best is None or score > best[0]:
                    best = (score, frame)
            # フレーム数のメタデータは実際より多いことがあるので、読めなくなったら終える。
            if best is None:
                break
            name = f"frame_{written:05d}.jpg"
            image = best[1]
            if net is not None:
                image, mask = cut_out(image, net)
                cv2.imwrite(str(mask_dir / name), mask, [cv2.IMWRITE_JPEG_QUALITY, 95])
            cv2.imwrite(str(out_dir / name), image, [cv2.IMWRITE_JPEG_QUALITY, 95])
            written += 1
        return written
    finally:
        capture.release()


def thumbnail_jpeg(frame_paths: list[Path]) -> bytes:
    """Return the middle frame, shrunk for the scene list, as JPEG bytes."""
    image = resize_long_side(
        cv2.imread(str(frame_paths[len(frame_paths) // 2])), THUMBNAIL_LONG_SIDE
    )
    ok, jpeg = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise VideoError("the thumbnail could not be encoded")
    return jpeg.tobytes()


def handler(event, context):
    scene_id = event["sceneId"]
    bucket = os.environ["BUCKET_NAME"]
    s3 = common.client("s3")
    work = Path("/tmp") / scene_id
    shutil.rmtree(work, ignore_errors=True)
    try:
        video = work / "video"
        frames = work / "images"
        masks = work / "masks"
        work.mkdir(parents=True)
        s3.download_file(bucket, f"uploads/{scene_id}/video", str(video))
        count = extract_frames(
            video, frames, mask_dir=masks if event.get("cutout", False) else None
        )
        if count < 20:
            raise VideoError(f"too few frames were extracted ({count})")
        prefix = common.work_prefix(scene_id)
        with ThreadPoolExecutor(max_workers=16) as pool:
            list(
                pool.map(
                    lambda p: s3.upload_file(
                        str(p), bucket, f"{prefix}/{p.parent.name}/{p.name}"
                    ),
                    [*sorted(frames.glob("*.jpg")), *sorted(masks.glob("*.jpg"))],
                )
            )
        thumbnail_key = f"scenes/{scene_id}/output/thumbnail.jpg"
        s3.put_object(
            Bucket=bucket,
            Key=thumbnail_key,
            Body=thumbnail_jpeg(sorted(frames.glob("*.jpg"))),
            ContentType="image/jpeg",
        )
        logger.info(
            "extracted %d frames for scene %s (cutout: %s)",
            count,
            scene_id,
            event.get("cutout", False),
        )
        return {"frameCount": count, "thumbnailKey": thumbnail_key}
    finally:
        shutil.rmtree(work, ignore_errors=True)
