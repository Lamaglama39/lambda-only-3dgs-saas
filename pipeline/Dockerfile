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

COPY src/common.py src/extract.py src/sfm.py ${LAMBDA_TASK_ROOT}/
CMD ["extract.handler"]
