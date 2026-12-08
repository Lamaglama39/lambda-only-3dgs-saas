"""Run trainer.train on CPU with a stand-in for gsplat, to check the loop without CUDA."""

import sys
import types

import pytest
import torch
import trainer
from test_train_parts import read_ply, write_scene


class FakeStrategy:
    def __init__(self, cap_max):
        self.calls = 0

    def check_sanity(self, params, optimizers):
        assert set(params.keys()) <= set(optimizers)

    def initialize_state(self):
        return {}

    def step_post_backward(self, params, optimizers, state, step, info, lr):
        assert lr > 0
        self.calls += 1


@pytest.fixture
def fake_gsplat(monkeypatch):
    strategies = []

    def rasterization(
        means,
        quats,
        scales,
        opacities,
        colors,
        viewmats,
        Ks,
        width,
        height,
        sh_degree,
        packed,
    ):
        # 本物の代わりに、平均色と平均の不透明度を全画素に塗る(パラメーターまで勾配が流れればよい)。
        color = (
            (colors[:, 0, :] * opacities[:, None]).mean(0)
            + scales.mean() * 0
            + quats.mean() * 0
        )
        alpha = opacities.mean()[None]
        return (
            color.expand(1, height, width, 3),
            alpha.expand(1, height, width, 1),
            {"sh_degree": sh_degree},
        )

    def make_strategy(cap_max):
        strategies.append(FakeStrategy(cap_max))
        return strategies[-1]

    monkeypatch.setitem(
        sys.modules, "gsplat", types.SimpleNamespace(rasterization=rasterization)
    )
    monkeypatch.setitem(
        sys.modules,
        "gsplat.strategy",
        types.SimpleNamespace(MCMCStrategy=make_strategy),
    )
    return strategies


def test_train_runs_all_steps_and_writes_ply(tmp_path, fake_gsplat):
    write_scene(tmp_path / "sfm", [[2, 0, 0], [-2, 0, 0], [0, 2, 0]])
    progress = []
    stats = trainer.train(
        tmp_path / "sfm",
        tmp_path / "scene.ply",
        trainer.Config(max_steps=201),
        on_progress=progress.append,
        device="cpu",
    )
    assert stats["steps"] == 201 and stats["numGaussians"] == 200
    assert progress == [0, 100, 200]
    assert fake_gsplat[0].calls == 201
    names, data = read_ply(tmp_path / "scene.ply")
    assert data.shape[0] == 200


def test_train_stops_at_time_budget(tmp_path, fake_gsplat):
    write_scene(tmp_path / "sfm", [[2, 0, 0], [-2, 0, 0], [0, 2, 0]])
    stats = trainer.train(
        tmp_path / "sfm",
        tmp_path / "scene.ply",
        trainer.Config(max_steps=1000, time_budget_seconds=0),
        device="cpu",
    )
    assert stats["steps"] == 1
    assert (tmp_path / "scene.ply").exists()


def test_train_moves_the_rendered_color_toward_the_images(tmp_path, fake_gsplat):
    write_scene(
        tmp_path / "sfm", [[2, 0, 0], [-2, 0, 0], [0, 2, 0]]
    )  # 画像はすべて灰色(128)
    target = 128 / 255

    def rendered(path):
        names, data = read_ply(path)
        sh0 = torch.tensor(data[:, names.index("f_dc_0")])
        opacity = torch.sigmoid(torch.tensor(data[:, names.index("opacity")]))
        return (sh0 * opacity).mean().item()

    before = trainer.train(
        tmp_path / "sfm",
        tmp_path / "before.ply",
        trainer.Config(max_steps=1),
        device="cpu",
    )
    after = trainer.train(
        tmp_path / "sfm",
        tmp_path / "after.ply",
        trainer.Config(max_steps=300),
        device="cpu",
    )
    assert (
        abs(rendered(tmp_path / "after.ply") - target)
        < abs(rendered(tmp_path / "before.ply") - target) / 2
    )
    # 評価に回した画像(0番目)でも、学習で近づいた分だけPSNRが上がる。
    assert after["psnr"] > before["psnr"]


def test_train_without_evaluation_uses_every_view(tmp_path, fake_gsplat):
    write_scene(tmp_path / "sfm", [[2, 0, 0], [-2, 0, 0], [0, 2, 0]])
    stats = trainer.train(
        tmp_path / "sfm",
        tmp_path / "scene.ply",
        trainer.Config(max_steps=10, eval_every=0),
        device="cpu",
    )
    assert "psnr" not in stats


def test_train_with_masks_makes_the_background_transparent(tmp_path, fake_gsplat):
    # 背景を黒くした画像(マスクはすべて背景)。マスクがなければ黒く塗るだけで済むが、
    # マスクがあれば背景の色が毎回変わるので、ガウシアンを透明にするしかない。
    def mean_opacity(path):
        names, data = read_ply(path)
        return torch.sigmoid(torch.tensor(data[:, names.index("opacity")])).mean()

    opacities = []
    for name, masks in [("plain", False), ("masked", True)]:
        write_scene(
            tmp_path / name, [[2, 0, 0], [-2, 0, 0], [0, 2, 0]], value=0, masks=masks
        )
        trainer.train(
            tmp_path / name,
            tmp_path / f"{name}.ply",
            trainer.Config(max_steps=300),
            device="cpu",
        )
        opacities.append(mean_opacity(tmp_path / f"{name}.ply"))
    assert opacities[1] < opacities[0] / 2
