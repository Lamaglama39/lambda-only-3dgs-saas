"""Estimate camera poses with COLMAP (pycolmap, CPU) and export them for training."""

import itertools
import json
import logging
import os
import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import common
import numpy as np
import pycolmap

logger = logging.getLogger()
logger.setLevel(logging.INFO)

MAX_IMAGE_SIZE = 2000
MAX_FEATURES = 8192
SEQUENTIAL_OVERLAP = 15
# この間隔で間引いたフレームの間は、すべての組み合わせを照合する。
LOOP_STEP = 5
# 焦点距離の候補(長辺に対する比)。スマホの超広角から望遠までを含める。
FOCAL_RATIOS = np.arange(0.3, 2.0, 0.01)
MIN_FUNDAMENTALS = 10


class SfmError(Exception):
    """Camera poses could not be estimated."""


def estimate_focal(fundamentals: np.ndarray, width: int, height: int) -> float:
    """Focal length (pixels) that makes E = K^T F K closest to an essential matrix (two equal singular values).

    fundamentals is an (N, 3, 3) array; the principal point is assumed to be the image center.
    """
    long_side = max(width, height)

    def cost(ratio: float) -> float:
        f = ratio * long_side
        k = np.array([[f, 0, width / 2], [0, f, height / 2], [0, 0, 1]])
        s = np.linalg.svd(k.T @ fundamentals @ k, compute_uv=False)
        return float(np.median((s[:, 0] - s[:, 1]) / s[:, 0]))

    return float(min(FOCAL_RATIOS, key=cost) * long_side)


def set_focal_prior(database: Path) -> None:
    """Store the focal length estimated from the verified image pairs as the camera's prior."""
    db = pycolmap.Database.open(database)
    try:
        fundamentals = [
            g.F for g in db.read_two_view_geometries()[1] if g.F is not None
        ]
        # shortcut: その場で回転しただけの動画はFが求まらず(パノラマ)、COLMAPの既定値のままになる。
        # 必要になったら、ホモグラフィー(K R K^-1)からも推定する。
        if len(fundamentals) < MIN_FUNDAMENTALS:
            return
        camera = db.read_all_cameras()[0]
        camera.focal_length = estimate_focal(
            np.array(fundamentals), camera.width, camera.height
        )
        camera.has_prior_focal_length = True
        db.update_camera(camera)
        logger.info("focal length prior: %.1f px", camera.focal_length)
    finally:
        db.close()


def reconstruct(
    image_dir: Path, work_dir: Path, mask_dir: Path | None = None
) -> pycolmap.Reconstruction:
    """Run feature extraction, sequential and loop matching and mapping, then undistort the images.

    Returns the undistorted (PINHOLE) reconstruction stored under work_dir/undistorted. With mask_dir
    (masks named like the images), the masks are undistorted the same way into work_dir/undistorted_masks/images.
    """
    database = work_dir / "database.db"
    extraction = pycolmap.FeatureExtractionOptions()
    extraction.max_image_size = MAX_IMAGE_SIZE
    extraction.sift.max_num_features = MAX_FEATURES
    pycolmap.extract_features(
        database,
        image_dir,
        camera_mode=pycolmap.CameraMode.SINGLE,
        extraction_options=extraction,
        device=pycolmap.Device.cpu,
    )
    pycolmap.match_sequential(
        database,
        pairing_options=pycolmap.SequentialPairingOptions(overlap=SEQUENTIAL_OVERLAP),
        device=pycolmap.Device.cpu,
    )
    # 近いフレームだけの照合では、2周目と1周目、撮り終わりと撮り始めがつながらず、ずれて切り目(二重の壁)になった。
    # すべての組み合わせは200枚で照合が約12倍(Lambdaで約22分)になるので、間引いたフレームの間だけすべて照合する。
    names = sorted(p.name for p in image_dir.glob("*.jpg"))[::LOOP_STEP]
    loop_pairs = work_dir / "loop_pairs.txt"
    loop_pairs.write_text(
        "".join(f"{a} {b}\n" for a, b in itertools.combinations(names, 2))
    )
    pycolmap.match_image_pairs(
        database,
        pairing_options=pycolmap.ImportedPairingOptions(match_list_path=loop_pairs),
        device=pycolmap.Device.cpu,
    )
    # 動画のフレームにはEXIFがなく、COLMAPは焦点距離を長辺の1.2倍と仮定する。global mappingはこの値に頼るので、
    # 広角のスマホでその場で回って撮ると、カメラが内向きに並ぶ裏返しのシーンになった(実際は長辺の約0.5倍)。
    set_focal_prior(database)

    sparse = work_dir / "sparse"
    sparse.mkdir(parents=True, exist_ok=True)
    try:
        reconstructions = pycolmap.global_mapping(database, image_dir, sparse)
    except Exception:  # noqa: BLE001
        logger.exception("global mapping failed, falling back to incremental mapping")
        reconstructions = {}
    if not reconstructions:
        shutil.rmtree(sparse)
        sparse.mkdir()
        reconstructions = pycolmap.incremental_mapping(database, image_dir, sparse)
    if not reconstructions:
        raise SfmError("camera poses could not be estimated")

    best = max(reconstructions.values(), key=lambda r: r.num_reg_images())
    n_images = len(list(image_dir.glob("*.jpg")))
    if best.num_reg_images() < n_images / 2:
        raise SfmError(
            f"only {best.num_reg_images()} of {n_images} images were registered"
        )

    best_dir = work_dir / "best"
    best_dir.mkdir(exist_ok=True)
    best.write(best_dir)
    undistorted = work_dir / "undistorted"
    pycolmap.undistort_images(undistorted, best_dir, image_dir, output_type="COLMAP")
    if mask_dir:
        pycolmap.undistort_images(
            work_dir / "undistorted_masks", best_dir, mask_dir, output_type="COLMAP"
        )
    return pycolmap.Reconstruction(undistorted / "sparse")


def export(reconstruction: pycolmap.Reconstruction) -> tuple[dict, np.ndarray]:
    """Convert a PINHOLE reconstruction to cameras.json content and an (N, 6) float32 point array.

    Poses are world-to-camera (COLMAP convention, OpenCV camera axes).
    """
    images = []
    for image in sorted(reconstruction.images.values(), key=lambda i: i.name):
        if not image.has_pose:
            continue
        camera = image.camera
        fx, fy, cx, cy = camera.params[:4]
        images.append(
            {
                "name": image.name,
                "width": camera.width,
                "height": camera.height,
                "fx": float(fx),
                "fy": float(fy),
                "cx": float(cx),
                "cy": float(cy),
                "worldToCamera": image.cam_from_world().matrix().tolist(),
            }
        )
    points = np.array(
        [[*p.xyz, *p.color] for p in reconstruction.points3D.values()],
        dtype=np.float32,
    ).reshape(-1, 6)
    return {"images": images}, points


def align_up(cameras: dict, points: np.ndarray) -> None:
    """Rotate the world in place so that the average camera "down" (image y axis) becomes +y.

    COLMAP's world axes follow the first images, so scenes come out tilted. When the cameras
    walk around the subject, the horizontal parts of their tilt cancel out and gravity remains.
    """
    down = np.mean(
        [np.array(c["worldToCamera"])[1, :3] for c in cameras["images"]], axis=0
    )
    down /= np.linalg.norm(down)
    y = np.array([0.0, 1.0, 0.0])
    axis, cos = np.cross(down, y), float(down @ y)
    if cos < -1 + 1e-9:
        rotation = np.diag([1.0, -1.0, -1.0])  # downが-yのときはx軸まわりに180度回す。
    else:
        k = np.array(
            [[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]]
        )
        rotation = np.eye(3) + k + k @ k / (1 + cos)
    for camera in cameras["images"]:
        world_to_camera = np.array(camera["worldToCamera"])
        world_to_camera[:, :3] = world_to_camera[:, :3] @ rotation.T
        camera["worldToCamera"] = world_to_camera.tolist()
    points[:, :3] = points[:, :3] @ rotation.T.astype(np.float32)


def start_view(cameras: dict) -> dict:
    """Classify the capture and return where the viewer should start.

    Returns {"mode": "orbit", "position": [...], "target": [...]} when the cameras look toward their
    common center (walking around a subject): start at the first camera, facing the point closest to
    every camera's line of sight. Returns {"mode": "inside", "position": [...], "target": [...]} when
    they look away from it (turning around on the spot): start at the average camera position, facing
    the first frame.
    """
    poses = [np.array(c["worldToCamera"]) for c in cameras["images"]]
    centers = np.array([-p[:3, :3].T @ p[:3, 3] for p in poses])
    forwards = np.array([p[2, :3] for p in poses])
    middle = centers.mean(axis=0)
    to_middle = middle - centers
    distances = np.linalg.norm(to_middle, axis=1)
    # その場で回っただけのカメラは中心にほぼ重なり、向きを比べられないので、外向きとして数える。
    cosines = np.where(
        distances > 1e-6,
        np.einsum("ij,ij->i", forwards, to_middle) / np.maximum(distances, 1e-6),
        -1.0,
    )
    if np.mean(cosines < 0) <= 0.5:
        # ビューアが全ガウシアンの範囲から視点を決めると、部屋の外に散ったガウシアンで範囲が広がり、
        # 何もない暗い所から見ることになった。最初のフレームの位置から、全カメラの視線にいちばん近い点を見る。
        across = np.eye(3) - forwards[:, :, None] * forwards[:, None, :]
        target = np.linalg.lstsq(
            across.sum(axis=0), np.einsum("nij,nj->i", across, centers), rcond=None
        )[0]
        return {
            "mode": "orbit",
            "position": centers[0].round(4).tolist(),
            "target": target.round(4).tolist(),
        }
    return {
        "mode": "inside",
        "position": middle.round(4).tolist(),
        "target": (middle + forwards[0]).round(4).tolist(),
    }


def handler(event, context):
    scene_id = event["sceneId"]
    bucket = os.environ["BUCKET_NAME"]
    s3 = common.client("s3")
    prefix = common.work_prefix(scene_id)
    work = Path("/tmp") / scene_id
    shutil.rmtree(work, ignore_errors=True)
    try:
        # masksは物体を切り抜いたシーンにだけある。
        keys = [
            obj["Key"]
            for folder in ("images", "masks")
            for page in s3.get_paginator("list_objects_v2").paginate(
                Bucket=bucket, Prefix=f"{prefix}/{folder}/"
            )
            for obj in page.get("Contents", [])
        ]
        for folder in ("images", "masks"):
            (work / folder).mkdir(parents=True)
        with ThreadPoolExecutor(max_workers=16) as pool:
            list(
                pool.map(
                    lambda k: s3.download_file(
                        bucket, k, str(work / Path(k).parent.name / Path(k).name)
                    ),
                    keys,
                )
            )

        masks = work / "masks"
        reconstruction = reconstruct(
            work / "images", work, masks if any(masks.iterdir()) else None
        )
        cameras, points = export(reconstruction)
        align_up(cameras, points)
        out = work / "out"
        out.mkdir()
        (out / "cameras.json").write_text(json.dumps(cameras))
        np.save(out / "points.npy", points)

        uploads = [
            (out / "cameras.json", f"{prefix}/sfm/cameras.json"),
            (out / "points.npy", f"{prefix}/sfm/points.npy"),
        ]
        uploads += [
            (p, f"{prefix}/sfm/{folder}/{p.name}")
            for folder, source in [
                ("images", "undistorted"),
                ("masks", "undistorted_masks"),
            ]
            for p in sorted((work / source / "images").glob("*"))
        ]
        with ThreadPoolExecutor(max_workers=16) as pool:
            list(pool.map(lambda u: s3.upload_file(str(u[0]), bucket, u[1]), uploads))
        view = start_view(cameras)
        logger.info(
            "registered %d images and %d points for scene %s (%s capture)",
            len(cameras["images"]),
            len(points),
            scene_id,
            view["mode"],
        )
        return {
            "registeredImages": len(cameras["images"]),
            "points": len(points),
            "startView": view,
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)
