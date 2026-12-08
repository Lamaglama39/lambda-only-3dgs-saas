# タグは差し替えられる可能性があるため、AWS公式のLambdaベースイメージをダイジェストで固定する。
ARG BASE_IMAGE=public.ecr.aws/lambda/nodejs:24@sha256:7db1a30cdb232e09e3941728094d7df38689be237030544f8675a1401b83cbd1
FROM ${BASE_IMAGE}

COPY package.json package-lock.json ${LAMBDA_TASK_ROOT}/
# webgpuのpostinstallはGPUでSOGを圧縮するときだけ必要。CPUで圧縮するので、インストール時のスクリプトは動かさない。
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY src/ ${LAMBDA_TASK_ROOT}/src/
CMD ["src/index.handler"]
