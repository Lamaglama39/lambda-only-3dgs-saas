# Lambda Splat

スマホで撮った動画から3D Gaussian Splatting(3DGS)のシーンを作り、ブラウザで見て、切り抜きを編集できるSaaSです。
コードを動かす場所は、すべてLambda(Event Functions、Managed Instances、durable functions、Web Functions、MicroVMs)にしています。

![システム構成図](docs/images/architecture.drawio.png)

## フォルダ構成

```text
apps/
  web/        画面(Vite、TypeScript、Spark)
  api/        API(Node.js、Hono)
  pipeline/   パイプラインの起動と制御、フレーム抽出、カメラ位置推定(Python)
  train/      学習(Python、gsplat)
  convert/    .plyから.sogへの変換(Node.js、splat-transform)
  session/    共同編集のサーバー(Node.js、WebSocket)
terraform/    インフラ
docs/         資料
```

## 必要なもの

- Terraform 1.14以上
- uv、Python 3.13
- Node.js 24以上
- AWS CLI(ログインするユーザーの作成と、削除のときにMicroVMを止めるのに使う)
- AWSの認証情報と、東京リージョンでGPU(Running On-Demand G and VT instances)のクォータ

[mise](https://mise.jdx.dev/)を使うと、ツールをまとめて入れられます(バージョンは`mise.toml`)。`mise trust`は、このフォルダの設定(公開から7日以上経った版だけを入れる)を読ませるために最初に1回だけ実行します。

```bash
mise trust
mise install
```

## テスト

```bash
make install
make test
```

## デプロイ

```bash
make build
terraform -chdir=terraform init
terraform -chdir=terraform apply
```

- 最初は学習の関数(GPU)を作りません。GPUのクォータが承認されたら、`terraform -chdir=terraform apply -var deploy_gpu_function=true`で作ります
- 既定では、`terraform apply`を実行した端末のIPからだけアクセスできます

ログインするユーザーを作ります(セルフサインアップは無効)。仮パスワードがメールで届き、ログインするURLが表示されます。

```bash
make user EMAIL=you@example.com
```

## 削除

作ったリソースはすべて、次のコマンドで消えます。

```bash
terraform -chdir=terraform destroy
```

- S3のバケットとECRのリポジトリは、中に残ったファイルやイメージごと消します(`force_destroy`、`force_delete`)
- 編集のときにAPIが起動したMicroVMはTerraformの管理外です。止まっていないものが残るとMicroVMのイメージを消せないので、イメージを消す前にAWS CLIで止めます

## 資料

- [設計](docs/architecture.md)：構成、処理の流れ、S3のキー、制約
- [デプロイ](docs/deployment.md)：GPUの関数、コンテナイメージのビルド、アクセスの制限、カスタムドメイン、ユーザーの作成
- [開発](docs/development.md)：テストの範囲、依存のロック、整形
- [使い方](docs/usage.md)：シーンの作り方、撮り方、切り抜きの編集、共有
