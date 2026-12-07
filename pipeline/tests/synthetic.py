"""Render a textured room corner from an orbiting camera, for tests that need real SfM input."""

from pathlib import Path

import cv2
import numpy as np

WIDTH, HEIGHT, FOCAL = 640, 480, 500.0
K = np.array([[FOCAL, 0, WIDTH / 2], [0, FOCAL, HEIGHT / 2], [0, 0, 1]])

# 床と2枚の壁。外側の象限から見るので、互いに隠れない。
PLANES = [
    np.array([[0, 0, 0], [4, 0, 0], [4, 4, 0], [0, 4, 0]], float),
    np.array([[0, 0, 0], [0, 4, 0], [0, 4, 3], [0, 0, 3]], float),
    np.array([[0, 0, 0], [4, 0, 0], [4, 0, 3], [0, 0, 3]], float),
]


def _texture(rng: np.random.Generator, size: int = 1024) -> np.ndarray:
    noise = rng.integers(0, 256, (size // 8, size // 8, 3), dtype=np.uint8)
    texture = cv2.resize(noise, (size, size), interpolation=cv2.INTER_CUBIC)
    for _ in range(150):
        center = tuple(int(v) for v in rng.integers(0, size, 2))
        color = tuple(int(v) for v in rng.integers(0, 256, 3))
        cv2.circle(texture, center, int(rng.integers(8, 40)), color, -1)
    return texture


def _look_at(center: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    forward = (target - center) / np.linalg.norm(target - center)
    right = np.cross(forward, [0, 0, 1.0])
    right /= np.linalg.norm(right)
    down = np.cross(forward, right)
    rotation = np.stack([right, down, forward])
    return rotation, -rotation @ center


def render_orbit(n_views: int, seed: int = 0) -> list[np.ndarray]:
    rng = np.random.default_rng(seed)
    textures = [_texture(rng) for _ in PLANES]
    frames = []
    for azimuth in np.linspace(np.radians(15), np.radians(75), n_views):
        center = np.array([1.5 + 6 * np.cos(azimuth), 1.5 + 6 * np.sin(azimuth), 3.0])
        rotation, translation = _look_at(center, np.array([1.0, 1.0, 0.8]))
        frame = np.full((HEIGHT, WIDTH, 3), 255, np.uint8)
        for corners, texture in zip(PLANES, textures, strict=True):
            projected = (K @ (rotation @ corners.T + translation[:, None])).T
            projected = (projected[:, :2] / projected[:, 2:]).astype(np.float32)
            size = texture.shape[0] - 1
            source = np.array([[0, 0], [size, 0], [size, size], [0, size]], np.float32)
            homography = cv2.getPerspectiveTransform(source, projected)
            warped = cv2.warpPerspective(texture, homography, (WIDTH, HEIGHT))
            mask = cv2.warpPerspective(
                np.ones(texture.shape[:2], np.uint8), homography, (WIDTH, HEIGHT)
            )
            frame[mask > 0] = warped[mask > 0]
        frames.append(frame)
    return frames


def write_video(path: Path, frames: list[np.ndarray], fps: float = 30.0) -> None:
    writer = cv2.VideoWriter(
        str(path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (WIDTH, HEIGHT)
    )
    for frame in frames:
        writer.write(frame)
    writer.release()
