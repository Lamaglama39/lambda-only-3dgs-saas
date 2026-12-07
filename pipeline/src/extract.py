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


def extract_frames(video_path: Path, out_dir: Path, target: int = FRAME_TARGET) -> int:
    """Write the sharpest frame of each candidate group to out_dir and return the count."""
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
            cv2.imwrite(
                str(out_dir / f"frame_{written:05d}.jpg"),
                best[1],
                [cv2.IMWRITE_JPEG_QUALITY, 95],
            )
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
        work.mkdir(parents=True)
        s3.download_file(bucket, f"uploads/{scene_id}/video", str(video))
        count = extract_frames(video, frames)
        if count < 20:
            raise VideoError(f"too few frames were extracted ({count})")
        prefix = f"{common.work_prefix(scene_id)}/images"
        with ThreadPoolExecutor(max_workers=16) as pool:
            list(
                pool.map(
                    lambda p: s3.upload_file(str(p), bucket, f"{prefix}/{p.name}"),
                    sorted(frames.glob("*.jpg")),
                )
            )
        thumbnail_key = f"scenes/{scene_id}/output/thumbnail.jpg"
        s3.put_object(
            Bucket=bucket,
            Key=thumbnail_key,
            Body=thumbnail_jpeg(sorted(frames.glob("*.jpg"))),
            ContentType="image/jpeg",
        )
        logger.info("extracted %d frames for scene %s", count, scene_id)
        return {"frameCount": count, "thumbnailKey": thumbnail_key}
    finally:
        shutil.rmtree(work, ignore_errors=True)
