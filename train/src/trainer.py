"""3DGS training loop on top of gsplat (rasterization + MCMCStrategy)."""

import logging
import math
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from ply import write_ply
from scene import load_scene, scene_scale
from ssim import ssim

logger = logging.getLogger(__name__)

SH_C0 = 0.28209479177387814


@dataclass
class Config:
    max_steps: int = 7_000
    time_budget_seconds: float = 75 * 60
    cap_max: int = 1_000_000
    # convertはSHを捨てる(-H 0)。学習だけSHを使うと、SHで背景に紛れていたガウシアンが表示で色の粒になるのでそろえる。
    sh_degree: int = 0
    sh_degree_interval: int = 1_000
    ssim_lambda: float = 0.2
    # MCMCの論文と同じく、不透明度と大きさに正則化をかけて、不要なガウシアンを再配置しやすくする。
    opacity_reg: float = 0.01
    scale_reg: float = 0.01
    init_opacity: float = 0.5
    init_scale: float = 0.1
    seed: int = 0


def knn_distance(points: torch.Tensor, k: int = 3, chunk: int = 4096) -> torch.Tensor:
    """Mean distance to the k nearest neighbors of each point."""
    distances = []
    for start in range(0, len(points), chunk):
        d = torch.cdist(points[start : start + chunk], points)
        distances.append(d.topk(k + 1, largest=False).values[:, 1:].mean(1))
    return torch.cat(distances)


def init_gaussians(
    points: np.ndarray, config: Config, device: str = "cpu"
) -> torch.nn.ParameterDict:
    xyz = torch.from_numpy(points[:, :3]).to(device)
    rgb = torch.from_numpy(points[:, 3:] / 255.0).float().to(device)
    n = len(xyz)
    distances = knn_distance(xyz).clamp_min(1e-7)
    generator = torch.Generator(device=device).manual_seed(config.seed)
    params = {
        "means": xyz,
        "scales": torch.log(distances * config.init_scale)[:, None].repeat(1, 3),
        "quats": torch.rand((n, 4), generator=generator, device=device),
        "opacities": torch.logit(torch.full((n,), config.init_opacity, device=device)),
        "sh0": ((rgb - 0.5) / SH_C0)[:, None, :],
        "shN": torch.zeros((n, (config.sh_degree + 1) ** 2 - 1, 3), device=device),
    }
    return torch.nn.ParameterDict({k: torch.nn.Parameter(v) for k, v in params.items()})


def create_optimizers(
    params: torch.nn.ParameterDict, scale: float
) -> dict[str, torch.optim.Optimizer]:
    # 学習率はgsplatのsimple_trainer.pyの既定値に合わせる。位置だけシーンの大きさで調整する。
    lrs = {
        "means": 1.6e-4 * scale,
        "scales": 5e-3,
        "quats": 1e-3,
        "opacities": 5e-2,
        "sh0": 2.5e-3,
        "shN": 2.5e-3 / 20,
    }
    return {
        name: torch.optim.Adam(
            [{"params": params[name], "lr": lr, "name": name}], eps=1e-15
        )
        for name, lr in lrs.items()
    }


def train(
    scene_dir: Path,
    output: Path,
    config: Config,
    on_progress: Callable[[int], None] | None = None,
    device: str = "cuda",
) -> dict:
    """Train Gaussians for the scene and write them to output as PLY. Returns training statistics."""
    # gsplatはCUDAが必要なので、GPUのない環境(テスト)でもこのモジュールを読めるように遅れてimportする。
    from gsplat import rasterization
    from gsplat.strategy import MCMCStrategy

    started = time.monotonic()
    views, points = load_scene(scene_dir)
    scale = scene_scale(views)
    params = init_gaussians(points, config, device)
    optimizers = create_optimizers(params, scale)
    scheduler = torch.optim.lr_scheduler.ExponentialLR(
        optimizers["means"], gamma=0.01 ** (1.0 / config.max_steps)
    )
    strategy = MCMCStrategy(cap_max=config.cap_max)
    strategy.check_sanity(params, optimizers)
    state = strategy.initialize_state()

    images = [torch.from_numpy(v.image).to(device) for v in views]
    Ks = [torch.from_numpy(v.K).to(device) for v in views]
    viewmats = [torch.from_numpy(v.world_to_camera).to(device) for v in views]
    rng = np.random.default_rng(config.seed)

    step = 0
    for step in range(config.max_steps):
        if time.monotonic() - started > config.time_budget_seconds:
            logger.warning("time budget exceeded at step %d", step)
            break
        i = int(rng.integers(len(views)))
        height, width = images[i].shape[:2]
        renders, _, info = rasterization(
            means=params["means"],
            quats=params["quats"],
            scales=torch.exp(params["scales"]),
            opacities=torch.sigmoid(params["opacities"]),
            colors=torch.cat([params["sh0"], params["shN"]], 1),
            viewmats=viewmats[i][None],
            Ks=Ks[i][None],
            width=width,
            height=height,
            sh_degree=min(step // config.sh_degree_interval, config.sh_degree),
            packed=False,
        )
        prediction = renders[0]
        target = images[i].float() / 255.0
        loss = (1 - config.ssim_lambda) * (prediction - target).abs().mean()
        loss = loss + config.ssim_lambda * (
            1 - ssim(prediction.permute(2, 0, 1)[None], target.permute(2, 0, 1)[None])
        )
        loss = loss + config.opacity_reg * torch.sigmoid(params["opacities"]).mean()
        loss = loss + config.scale_reg * torch.exp(params["scales"]).mean()
        loss.backward()

        for optimizer in optimizers.values():
            optimizer.step()
            optimizer.zero_grad(set_to_none=True)
        scheduler.step()
        strategy.step_post_backward(
            params=params,
            optimizers=optimizers,
            state=state,
            step=step,
            info=info,
            lr=scheduler.get_last_lr()[0],
        )
        if on_progress and step % 100 == 0:
            on_progress(step)
        if not math.isfinite(loss.item()):
            raise RuntimeError(f"loss diverged at step {step}")

    export(params, output)
    return {
        "steps": step + 1,
        "numGaussians": len(params["means"]),
        "elapsedSeconds": round(time.monotonic() - started),
    }


def export(params: torch.nn.ParameterDict, output: Path) -> None:
    with torch.no_grad():
        arrays = {k: v.detach().cpu().numpy() for k, v in params.items()}
    write_ply(
        output,
        means=arrays["means"],
        scales=arrays["scales"],
        quats=arrays["quats"] / np.linalg.norm(arrays["quats"], axis=1, keepdims=True),
        opacities=arrays["opacities"],
        sh0=arrays["sh0"],
        sh_rest=arrays["shN"],
    )
