"""Write Gaussians in the PLY layout of the original 3DGS implementation (read by splat-transform)."""

from pathlib import Path

import numpy as np


def property_names(n_rest: int) -> list[str]:
    return [
        "x", "y", "z", "nx", "ny", "nz",
        "f_dc_0", "f_dc_1", "f_dc_2",
        *[f"f_rest_{i}" for i in range(n_rest)],
        "opacity",
        "scale_0", "scale_1", "scale_2",
        "rot_0", "rot_1", "rot_2", "rot_3",
    ]  # fmt: skip


def write_ply(
    path: Path,
    means: np.ndarray,
    scales: np.ndarray,
    quats: np.ndarray,
    opacities: np.ndarray,
    sh0: np.ndarray,
    sh_rest: np.ndarray,
) -> None:
    """Write raw (pre-activation) parameters.

    scales are log scales, opacities are logits, quats are wxyz, sh0 is [N, 1, 3] and sh_rest is [N, K, 3].
    """
    n = len(means)
    # 元の実装に合わせて、f_restはチャンネルごとに係数を並べる(R0..RK, G0..GK, B0..BK)。
    rest = sh_rest.transpose(0, 2, 1).reshape(n, -1)
    data = np.concatenate(
        [
            means,
            np.zeros_like(means),
            sh0.reshape(n, 3),
            rest,
            opacities.reshape(n, 1),
            scales,
            quats,
        ],
        axis=1,
    ).astype("<f4")
    names = property_names(rest.shape[1])
    header = (
        "ply\nformat binary_little_endian 1.0\n"
        f"element vertex {n}\n"
        + "".join(f"property float {name}\n" for name in names)
        + "end_header\n"
    )
    with open(path, "wb") as f:
        f.write(header.encode("ascii"))
        f.write(data.tobytes())
