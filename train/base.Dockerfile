# 学習のイメージの土台(torch、依存、gsplat)。gsplatのコンパイルに約90分かかるので、学習のコード(Dockerfile)とは分ける。
# CodeBuildは、このファイルと依存のハッシュのタグ(base-...)がECRになければ、先にこれをビルドする。
# 実行用のベースイメージ。FROMで使うARGは最初のFROMより前で宣言する必要がある。
# タグは差し替えられる可能性があるため、AWS公式のLambdaベースイメージをダイジェストで固定する。
ARG BASE_IMAGE=public.ecr.aws/lambda/python:3.13@sha256:f997db32f844709767d5dae2c1767a93797fc88e2f15c4075e3e50866368213d

# gsplatのCUDA拡張をビルドするステージ。
# glibc 2.28(Rocky Linux 8)でビルドするのは、実行環境(AL2023、glibc 2.34)でも動かすため。
# gsplatはCUDA 12.8以上のCCCL(cuda::ceil_div)を使うため、ビルドだけ12.8にする。実行時はtorchに同梱のCUDA 12.6で動く
# (CUDA 12のマイナーバージョン互換)。
FROM nvidia/cuda:12.8.1-devel-rockylinux8@sha256:1e691b94ea18b6c47f19e4f091ba1679f7eaf388dc07261f3ae24272b6e2afba AS build

ARG GSPLAT_COMMIT=512d366b67073d77ca099ede742683c165dfc23b
# g6(L4)だけで動かすので8.9だけにする。T4、A10Gの分(7.5、8.6)も含めると、CodeBuildのLARGEで2時間を超えた。
# ほかのGPUのインスタンスタイプを使うときは、そのアーキテクチャを足す。
ENV TORCH_CUDA_ARCH_LIST="8.9" \
    MAX_JOBS=4 \
    UV_PYTHON_INSTALL_DIR=/opt/python

COPY --from=astral/uv:0.10.9@sha256:10902f58a1606787602f303954cea099626a4adb02acbac4c69920fe9d278f82 /uv /usr/local/bin/uv
# gsplatはC++20でビルドする。Rocky Linux 8標準のGCC 8は-std=c++20に対応していないため、gcc-toolsetのGCC 12を使う。
RUN dnf install -y git gcc-toolset-12-gcc-c++ && dnf clean all
RUN uv python install 3.13 && uv venv /opt/venv --python 3.13

COPY requirements-torch.txt requirements-extra.txt /tmp/
RUN uv pip install --python /opt/venv --require-hashes --no-deps --only-binary :all: \
      -r /tmp/requirements-torch.txt -r /tmp/requirements-extra.txt \
 && uv pip install --python /opt/venv pip wheel

RUN . /opt/rh/gcc-toolset-12/enable && /opt/venv/bin/pip wheel --no-build-isolation --no-deps -w /wheels \
      "git+https://github.com/nerfstudio-project/gsplat.git@${GSPLAT_COMMIT}"

# 実行用のステージ。
FROM ${BASE_IMAGE}

COPY requirements-torch.txt requirements-extra.txt ${LAMBDA_TASK_ROOT}/
RUN pip install --no-cache-dir --require-hashes --no-deps --only-binary=:all: \
      --index-url https://pypi.org/simple \
      -r ${LAMBDA_TASK_ROOT}/requirements-torch.txt -r ${LAMBDA_TASK_ROOT}/requirements-extra.txt

COPY --from=build /wheels/ /tmp/wheels/
RUN pip install --no-cache-dir --no-deps /tmp/wheels/gsplat-*.whl && rm -rf /tmp/wheels
