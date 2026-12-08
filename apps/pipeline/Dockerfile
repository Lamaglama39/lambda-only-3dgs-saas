# extractとsfmで共用するイメージ。関数ごとにCMD(ハンドラー)をTerraformのimage_configで切り替える。
# タグは差し替えられる可能性があるため、AWS公式のLambdaベースイメージをダイジェストで固定する。
ARG BASE_IMAGE=public.ecr.aws/lambda/python:3.13@sha256:f997db32f844709767d5dae2c1767a93797fc88e2f15c4075e3e50866368213d
FROM ${BASE_IMAGE}

COPY requirements-cpu.txt ${LAMBDA_TASK_ROOT}/

# requirements-cpu.txtはuvで生成したハッシュ付きのロック(生成方法はREADMEを参照)。
# --only-binaryでビルド時にsetup.pyなどの任意コードが走らないようにする。
RUN pip install --no-cache-dir --require-hashes --no-deps --only-binary=:all: \
      --index-url https://pypi.org/simple \
      -r ${LAMBDA_TASK_ROOT}/requirements-cpu.txt

# 物体の切り抜き(extract)に使うU²-Net(Apache-2.0)。rembgのリリースのONNXを、ハッシュを確かめて入れる。
# OpenCVのDNNで動かすので、依存は増やさない。
ARG CUTOUT_MODEL_URL=https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net.onnx
ARG CUTOUT_MODEL_SHA256=8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491
RUN python -c "import hashlib, sys, urllib.request; data = urllib.request.urlopen(sys.argv[1]).read(); \
assert hashlib.sha256(data).hexdigest() == sys.argv[2], 'checksum mismatch'; open('/opt/u2net.onnx', 'wb').write(data)" \
      "$CUTOUT_MODEL_URL" "$CUTOUT_MODEL_SHA256"

COPY src/common.py src/extract.py src/sfm.py ${LAMBDA_TASK_ROOT}/
CMD ["extract.handler"]
