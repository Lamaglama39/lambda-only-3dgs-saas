# デプロイ

## 手順

```bash
make build
terraform -chdir=terraform init
terraform -chdir=terraform apply
```

最初は`deploy_gpu_function = false`(既定値)のまま作ります。GPUのクォータが承認されたら、学習関数を作ります。

```bash
terraform -chdir=terraform apply -var deploy_gpu_function=true
```

## コンテナイメージのビルド

コンテナイメージは、`terraform apply`の中でCodeBuildがビルドします(Terraform actionsの`aws_codebuild_start_build`)。
学習のイメージは、土台(`apps/train/base.Dockerfile`。torch、依存、gsplat)と、学習のコード(`apps/train/Dockerfile`)に分けてビルドします。
土台はgsplatのCUDA拡張をコンパイルするので約90分かかりますが、土台と依存を変えない限り作り直しません。学習のコードだけの変更は数分で終わります。

ビルドを待つ間にAWSの認証が切れると、`terraform apply`が止まります。ビルドはそのまま続きます。CodeBuildはすでにあるタグをビルドしないので、再ログインして`terraform apply`をやり直してください。

## アクセスの制限(WAF)

画面とAPIはCloudFrontのWAFを通ります。AWSのマネージドルール(IPレピュテーション、コアルールセット、既知の悪い入力)と、IPごとのレート制限(5分に1,000リクエスト)をかけます。

既定では、`terraform apply`を実行した端末のグローバルIPからだけアクセスできます(`allow_my_ip = true`)。IPは`https://checkip.amazonaws.com`で取得するので、端末のIPが変わったら`terraform apply`をやり直します。
ほかのIPも許可するときは`allowed_cidrs`に、制限しないときは`allow_my_ip = false`にして`allowed_cidrs`を空にします。

```hcl
# terraform.tfvars
allow_my_ip   = true
allowed_cidrs = ["203.0.113.0/24"]
```

## カスタムドメイン

作成済みのパブリックホストゾーンとサブドメインを指定すると、ACMの証明書(us-east-1)、CloudFrontの代替ドメイン、Route53のAレコードを作ります。指定しなければCloudFrontのドメインを使います。

```hcl
# terraform.tfvars
hosted_zone_name = "example.com"
subdomain        = "splat" # splat.example.comになる
```

## ユーザーを作る

ログインするユーザーは管理者が作ります(セルフサインアップは無効)。リポジトリの直下で実行します。

```bash
make user EMAIL=you@example.com
```

ユーザープールIDはTerraformの出力(`user_pool_id`)から読みます。最後に、ログインするURLが表示されます。
仮パスワードはCognitoからメールで届きます(差出人は`no-reply@verificationemail.com`)。Cognito標準のメール送信は1日50通までです。
