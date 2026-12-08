"""Load the SfM output (cameras.json, points.npy, undistorted images) produced by the sfm function."""

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image


@dataclass
class View:
    name: str
    image: np.ndarray  # [H, W, 3] uint8
    K: np.ndarray  # [3, 3]
    world_to_camera: np.ndarray  # [4, 4]
    # [H, W] uint8, 255 on the subject. Only scenes cut out from their background have one.
    mask: np.ndarray | None = None


def load_scene(root: Path) -> tuple[list[View], np.ndarray]:
    cameras = json.loads((root / "cameras.json").read_text())
    views = []
    for camera in cameras["images"]:
        image = np.array(Image.open(root / "images" / camera["name"]).convert("RGB"))
        K = np.array(
            [
                [camera["fx"], 0, camera["cx"]],
                [0, camera["fy"], camera["cy"]],
                [0, 0, 1],
            ],
            np.float32,
        )
        world_to_camera = np.eye(4, dtype=np.float32)
        world_to_camera[:3] = np.array(camera["worldToCamera"], np.float32)
        mask_path = root / "masks" / camera["name"]
        mask = (
            np.array(Image.open(mask_path).convert("L")) if mask_path.exists() else None
        )
        views.append(View(camera["name"], image, K, world_to_camera, mask))
    points = np.load(root / "points.npy").astype(np.float32)
    return views, points


def camera_centers(views: list[View]) -> np.ndarray:
    rotations = np.stack([v.world_to_camera[:3, :3] for v in views])
    translations = np.stack([v.world_to_camera[:3, 3] for v in views])
    return -np.einsum("nji,nj->ni", rotations, translations)


def scene_scale(views: list[View]) -> float:
    """Radius of the camera positions, used to scale the position learning rate."""
    centers = camera_centers(views)
    return float(np.linalg.norm(centers - centers.mean(0), axis=1).max() * 1.1)
