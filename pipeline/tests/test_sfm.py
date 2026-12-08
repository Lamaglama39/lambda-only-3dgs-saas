import json

import cv2
import numpy as np
import pytest
import sfm
from synthetic import WIDTH, render_orbit


@pytest.fixture(scope="module")
def work(tmp_path_factory):
    work = tmp_path_factory.mktemp("sfm")
    for folder in ("images", "masks"):
        (work / folder).mkdir()
    for i, frame in enumerate(render_orbit(24)):
        cv2.imwrite(str(work / "images" / f"frame_{i:05d}.jpg"), frame)
        cv2.imwrite(
            str(work / "masks" / f"frame_{i:05d}.jpg"),
            np.full(frame.shape[:2], 255, np.uint8),
        )
    return work


@pytest.fixture(scope="module")
def reconstruction(work):
    return sfm.reconstruct(work / "images", work, work / "masks")


def test_reconstruct_registers_most_images(reconstruction):
    assert reconstruction.num_reg_images() >= 20
    assert reconstruction.num_points3D() > 500


def test_reconstruct_undistorts_the_masks_like_the_images(reconstruction, work):
    for image in reconstruction.images.values():
        mask = cv2.imread(
            str(work / "undistorted_masks" / "images" / image.name),
            cv2.IMREAD_GRAYSCALE,
        )
        assert mask.shape == (image.camera.height, image.camera.width)


def test_export_writes_pinhole_cameras_and_points(reconstruction):
    cameras, points = sfm.export(reconstruction)
    first = cameras["images"][0]
    assert first["name"].startswith("frame_")
    # 歪み補正後でも焦点距離は元の値(500)に近いはず。
    assert first["fx"] == pytest.approx(500, rel=0.2)
    assert first["width"] <= WIDTH * 1.2
    assert np.array(first["worldToCamera"]).shape == (3, 4)
    assert points.dtype == np.float32 and points.shape[1] == 6
    assert 0 <= points[:, 3:].min() and points[:, 3:].max() <= 255
    json.dumps(cameras)


def test_estimate_focal_recovers_a_wide_phone_lens():
    rng = np.random.default_rng(0)
    width, height, focal = 720, 1280, 620.0
    k = np.array([[focal, 0, width / 2], [0, focal, height / 2], [0, 0, 1]])
    fundamentals = []
    for _ in range(30):
        rotation, _ = np.linalg.qr(np.eye(3) + 0.1 * rng.normal(size=(3, 3)))
        t = rng.normal(size=3)
        skew = np.array([[0, -t[2], t[1]], [t[2], 0, -t[0]], [-t[1], t[0], 0]])
        f = np.linalg.inv(k).T @ skew @ rotation @ np.linalg.inv(k)
        fundamentals.append(f / np.linalg.norm(f))
    # COLMAPの既定値(長辺の1.2倍、1536)ではなく、実際の焦点距離に近い値を返す。
    assert sfm.estimate_focal(np.array(fundamentals), width, height) == pytest.approx(
        focal, rel=0.02
    )


def test_reconstruct_rejects_unrelated_images(tmp_path):
    images = tmp_path / "images"
    images.mkdir()
    rng = np.random.default_rng(1)
    for i in range(10):
        cv2.imwrite(
            str(images / f"frame_{i:05d}.jpg"),
            rng.integers(0, 256, (480, 640, 3), dtype=np.uint8),
        )
    with pytest.raises(sfm.SfmError):
        sfm.reconstruct(images, tmp_path)


def test_align_up_makes_gravity_plus_y_without_moving_the_images():
    rng = np.random.default_rng(0)
    gravity = rng.normal(size=3)
    gravity /= np.linalg.norm(gravity)
    u = np.cross(gravity, [1.0, 0.0, 0.0])
    u /= np.linalg.norm(u)
    v = np.cross(gravity, u)
    images = []
    for angle in np.linspace(0, 2 * np.pi, 12, endpoint=False):
        # 被写体(原点)の周りを、上から見下ろしながら一周するカメラ。
        center = 3 * (np.cos(angle) * u + np.sin(angle) * v) - gravity
        z = -center / np.linalg.norm(center)
        x = np.cross(gravity, z)
        x /= np.linalg.norm(x)
        rotation = np.stack([x, np.cross(z, x), z])
        images.append(
            {
                "worldToCamera": np.hstack(
                    [rotation, -rotation @ center[:, None]]
                ).tolist()
            }
        )
    cameras = {"images": images}
    points = np.hstack([rng.normal(size=(50, 3)), np.zeros((50, 3))]).astype(np.float32)
    before = [
        np.array(c["worldToCamera"]) @ np.vstack([points[:, :3].T, np.ones(50)])
        for c in images
    ]

    sfm.align_up(cameras, points)

    down = np.mean(
        [np.array(c["worldToCamera"])[1, :3] for c in cameras["images"]], axis=0
    )
    np.testing.assert_allclose(down / np.linalg.norm(down), [0, 1, 0], atol=1e-6)
    after = [
        np.array(c["worldToCamera"]) @ np.vstack([points[:, :3].T, np.ones(50)])
        for c in cameras["images"]
    ]
    np.testing.assert_allclose(after, before, atol=1e-4)


def _camera(center, forward):
    """World-to-camera pose for a level camera (image y axis = +y, gravity) looking along forward."""
    z = np.asarray(forward, float) / np.linalg.norm(forward)
    x = np.cross([0.0, 1.0, 0.0], z)
    x /= np.linalg.norm(x)
    rotation = np.stack([x, np.cross(z, x), z])
    return {
        "worldToCamera": np.hstack(
            [rotation, -rotation @ np.asarray(center, float)[:, None]]
        ).tolist()
    }


def test_start_view_detects_walking_around_a_subject():
    angles = np.linspace(0, 2 * np.pi, 24, endpoint=False)
    centers = [3 * np.array([np.cos(a), 0.0, np.sin(a)]) for a in angles]
    # 被写体は原点から少し上(-y)にある。
    cameras = {"images": [_camera(c, [0.0, -0.5, 0.0] - c) for c in centers]}
    view = sfm.start_view(cameras)
    assert view["mode"] == "orbit"
    np.testing.assert_allclose(view["position"], centers[0], atol=1e-3)
    np.testing.assert_allclose(view["target"], [0.0, -0.5, 0.0], atol=1e-3)


def test_start_view_starts_inside_facing_the_first_frame():
    angles = np.linspace(0, 2 * np.pi, 24, endpoint=False)
    # 腕を伸ばして体ごと回る(半径0.5で外向き)。
    directions = [np.array([np.cos(a), 0.0, np.sin(a)]) for a in angles]
    cameras = {"images": [_camera(0.5 * d + [1.0, 0.0, 2.0], d) for d in directions]}
    view = sfm.start_view(cameras)
    assert view["mode"] == "inside"
    np.testing.assert_allclose(view["position"], [1.0, 0.0, 2.0], atol=1e-3)
    np.testing.assert_allclose(
        np.subtract(view["target"], view["position"]), directions[0], atol=1e-3
    )
