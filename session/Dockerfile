# MicroVMはスナップショットから起動するので、乱数の状態などがMicroVMどうしで重複しないよう、
# スナップショットに対応したOpenSSLを含むAWS公式のベースイメージを使う。
FROM public.ecr.aws/lambda/microvms:al2023-minimal@sha256:3e45d46e969eb0d34ea954aff12747e15ca3f4a594788812c7218445777fa4bc

# AL2023のNode.jsはシステムのOpenSSLを使う。名前空間付きの実行ファイル(node-24)で版を固定する。
RUN dnf install -y nodejs24 nodejs24-npm && dnf clean all

WORKDIR /app
COPY package.json package-lock.json ./
# webgpuのpostinstallはGPUでSOGを圧縮するときだけ必要。CPUで圧縮するので、インストール時のスクリプトは動かさない。
RUN npm-24 ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY src/ ./src/
EXPOSE 8080 9000
CMD ["node-24", "src/main.mjs"]
