import json

import numpy as np
import pytest
import scene
import torch
import trainer
from PIL import Image
from ply import property_names, write_ply
from ssim import ssim


def test_ssim_is_one_for_identical_images_and_lower_for_noise():
    torch.manual_seed(0)
    x = torch.rand(1, 3, 64, 64)
    assert ssim(x, x).item() == pytest.approx(1.0, abs=1e-5)
    noisy = (x + 0.2 * torch.randn_like(x)).clamp(0, 1)
    assert ssim(x, noisy).item() < 0.9


def test_ssim_has_gradients():
    x = torch.rand(1, 3, 32, 32, requires_grad=True)
    (1 - ssim(x, torch.rand(1, 3, 32, 32))).backward()
    assert x.grad is not None and torch.isfinite(x.grad).all()


def read_ply(path):
    raw = path.read_bytes()
    header, body = raw.split(b"end_header\n", 1)
    lines = header.decode().splitlines()
    count = int(
        next(line for line in lines if line.startswith("element vertex")).split()[-1]
    )
    names = [line.split()[-1] for line in lines if line.startswith("property")]
    return names, np.frombuffer(body, "<f4").reshape(count, len(names))


def test_write_ply_uses_the_3dgs_layout(tmp_path):
    n = 5
    sh_rest = np.arange(n * 15 * 3, dtype=np.float32).reshape(n, 15, 3)
    write_ply(
        tmp_path / "scene.ply",
        means=np.ones((n, 3)),
        scales=np.full((n, 3), -2.0),
        quats=np.tile([1.0, 0, 0, 0], (n, 1)),
        opacities=np.zeros(n),
        sh0=np.full((n, 1, 3), 0.5),
        sh_rest=sh_rest,
    )
    names, data = read_ply(tmp_path / "scene.ply")
    assert names == property_names(45)
    assert data.shape == (n, 62)
    column = {name: i for i, name in enumerate(names)}
    # f_rest_0..14は赤チャンネルの係数、f_rest_15は緑の最初の係数。
    assert data[0, column["f_rest_1"]] == sh_rest[0, 1, 0]
    assert data[0, column["f_rest_15"]] == sh_rest[0, 0, 1]
    assert data[0, column["rot_0"]] == 1.0


def write_scene(root, centers, value=128, masks=False):
    """Write a scene of flat gray images; with masks, every pixel is marked as background."""
    for folder in ("images", "masks"):
        (root / folder).mkdir(parents=True)
    images = []
    for i, center in enumerate(centers):
        name = f"frame_{i:05d}.jpg"
        Image.fromarray(np.full((48, 64, 3), value, np.uint8)).save(
            root / "images" / name
        )
        if masks:
            Image.fromarray(np.zeros((48, 64), np.uint8)).save(root / "masks" / name)
        world_to_camera = np.hstack([np.eye(3), -np.asarray(center, float)[:, None]])
        images.append(
            {"name": name, "width": 64, "height": 48, "fx": 50, "fy": 50, "cx": 32, "cy": 24,
             "worldToCamera": world_to_camera.tolist()}
        )  # fmt: skip
    (root / "cameras.json").write_text(json.dumps({"images": images}))
    rng = np.random.default_rng(0)
    points = np.hstack(
        [rng.normal(size=(200, 3)), rng.integers(0, 256, (200, 3))]
    ).astype(np.float32)
    np.save(root / "points.npy", points)


def test_load_scene_and_scale(tmp_path):
    write_scene(tmp_path, [[2, 0, 0], [-2, 0, 0], [0, 2, 0], [0, -2, 0]])
    views, points = scene.load_scene(tmp_path)
    assert len(views) == 4 and points.shape == (200, 6)
    assert views[0].image.shape == (48, 64, 3) and views[0].mask is None
    np.testing.assert_allclose(scene.camera_centers(views)[0], [2, 0, 0], atol=1e-6)
    assert scene.scene_scale(views) == pytest.approx(2.2)


def test_load_scene_reads_masks(tmp_path):
    write_scene(tmp_path, [[2, 0, 0], [-2, 0, 0]], masks=True)
    views, _ = scene.load_scene(tmp_path)
    assert views[0].mask.shape == (48, 64) and not views[0].mask.any()


def test_knn_distance():
    grid = torch.tensor([[0.0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]])
    np.testing.assert_allclose(
        trainer.knn_distance(grid, k=1, chunk=2).numpy(), [1, 1, 1, 1]
    )


def test_init_gaussians_and_optimizers(tmp_path):
    points = np.hstack(
        [np.random.default_rng(0).normal(size=(100, 3)), np.full((100, 3), 255)]
    ).astype(np.float32)
    params = trainer.init_gaussians(points, trainer.Config())
    assert params["means"].shape == (100, 3)
    assert params["shN"].shape == (100, 0, 3)
    assert torch.sigmoid(params["opacities"]).allclose(torch.tensor(0.5))
    # 白(255)は0次のSH係数で(1 - 0.5) / C0になる。
    assert params["sh0"][0, 0, 0].item() == pytest.approx(0.5 / trainer.SH_C0)
    optimizers = trainer.create_optimizers(params, scale=2.0)
    assert set(optimizers) == set(params.keys())
    assert optimizers["means"].param_groups[0]["lr"] == pytest.approx(3.2e-4)

    trainer.export(params, tmp_path / "scene.ply")
    names, data = read_ply(tmp_path / "scene.ply")
    rot = data[:, names.index("rot_0") : names.index("rot_3") + 1]
    np.testing.assert_allclose(np.linalg.norm(rot, axis=1), 1, rtol=1e-5)


def test_rotation_6d_is_identity_at_rest_and_a_rotation_otherwise():
    torch.testing.assert_close(
        trainer.rotation_6d(torch.tensor([1.0, 0, 0, 0, 1, 0])), torch.eye(3)
    )
    r = trainer.rotation_6d(torch.randn(6, generator=torch.Generator().manual_seed(0)))
    torch.testing.assert_close(r @ r.T, torch.eye(3), atol=1e-5, rtol=0)
    assert torch.linalg.det(r).item() == pytest.approx(1, abs=1e-5)


def test_correct_colors_ignores_a_shift_shared_by_every_image():
    image = torch.rand((4, 5, 3), generator=torch.Generator().manual_seed(0))
    affines = torch.zeros((3, 3, 4))
    affines[:, :, 3] = 0.2  # すべての画像が明るい = ガウシアンの色と区別できない
    torch.testing.assert_close(trainer.correct_colors(image, affines, 1), image)
    affines[2, :, 3] = 0.5  # 2番目の画像だけがほかより明るい
    assert (trainer.correct_colors(image, affines, 2) > image).all()
