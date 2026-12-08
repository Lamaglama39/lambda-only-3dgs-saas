### 共同編集のMicroVMのイメージ。実行中のMicroVMはAPIが起動するので、Terraformでは作らない。

data "archive_file" "session" {
  type        = "zip"
  source_dir  = "${path.module}/../apps/session"
  output_path = "${path.module}/../build/session.zip"
  excludes    = ["node_modules", "node_modules/**", "test", "test/**"]
}

resource "aws_s3_object" "session" {
  bucket = aws_s3_bucket.this["artifacts"].id
  # 中身が変わるとキーが変わり、イメージのビルドがやり直される。
  key    = "microvm/session-${substr(data.archive_file.session.output_sha256, 0, 12)}.zip"
  source = data.archive_file.session.output_path
  etag   = data.archive_file.session.output_md5
}

resource "aws_cloudwatch_log_group" "microvm" {
  name              = "/aws/lambda-microvms/${var.name_prefix}-session"
  retention_in_days = 7
}

# shortcut: AWS Provider(6.75.0)のaws_lambdamicrovms_imageはライフサイクルフックとメモリの設定に未対応のため、
# 対応済みのCloudFormationでイメージを作る。プロバイダーが対応したら置き換える。
resource "aws_cloudformation_stack" "microvm_image" {
  name = "${var.name_prefix}-session-image"

  template_body = jsonencode({
    AWSTemplateFormatVersion = "2010-09-09"
    Resources = {
      Image = {
        Type = "AWS::Lambda::MicrovmImage"
        Properties = {
          Name             = "${var.name_prefix}-session"
          Description      = "Collaborative editing session server for ${var.name_prefix}"
          BaseImageArn     = "arn:${local.partition}:lambda:${var.aws_region}:aws:microvm-image:${var.microvm_base_image_name}"
          BaseImageVersion = var.microvm_base_image_version
          BuildRoleArn     = aws_iam_role.microvm_build.arn
          # CloudFormationでは必須。使うリソースはrunHookPayloadで渡すので、環境変数と追加のOSの権限は持たせない。
          EnvironmentVariables     = []
          AdditionalOsCapabilities = []
          CodeArtifact             = { Uri = "s3://${aws_s3_object.session.bucket}/${aws_s3_object.session.key}" }
          # splat-transformが読み込むwebgpuのネイティブモジュールにlinux-arm64版がなく、ARMでは保存(SOGへの変換)が失敗するため。
          CpuConfigurations = [{ Architecture = "X86_64" }]
          # ビルド時にdnfでNode.jsを、npmで依存を入れるため。
          EgressNetworkConnectors = [local.network_connectors.egress]
          Hooks = {
            Port = 9000
            # run、suspend、terminateはS3を読み書きする。既定の待ち時間ではスナップショットから再開した直後の
            # 認証情報の取得と接続が間に合わず、runがタイムアウトしたため、上限の60秒にする。
            MicrovmHooks = {
              Run                       = "ENABLED"
              RunTimeoutInSeconds       = 60
              Resume                    = "ENABLED"
              Suspend                   = "ENABLED"
              SuspendTimeoutInSeconds   = 60
              Terminate                 = "ENABLED"
              TerminateTimeoutInSeconds = 60
            }
            MicrovmImageHooks = { Ready = "ENABLED" }
          }
          # 通常は2 GB。アクセスが増えたときは、その4倍(8 GB)まで縦に伸びる。
          Resources = [{ MinimumMemoryInMiB = 2048 }]
          Logging   = { CloudWatch = { LogGroup = aws_cloudwatch_log_group.microvm.name } }
        }
      }
    }
    Outputs = {
      ImageArn = { Value = { "Fn::GetAtt" = ["Image", "ImageArn"] } }
    }
  })

  timeouts {
    create = "60m"
    update = "60m"
  }

  # APIが起動したMicroVMはTerraformの管理外で、止まっていないもの(一時停止中も含む)が残るとイメージを消せず、
  # destroyがDELETE_FAILEDで止まった。消す前に、このイメージのMicroVMをすべて止め、止まるまで待つ。
  provisioner "local-exec" {
    when = destroy
    environment = {
      AWS_REGION = split(":", self.outputs.ImageArn)[3]
      IMAGE_ARN  = self.outputs.ImageArn
    }
    command = <<-EOT
      active() { aws lambda-microvms list-microvms --query "items[?imageArn=='$IMAGE_ARN' && state!='TERMINATED'].microvmId" --output text; }
      for id in $(active); do aws lambda-microvms terminate-microvm --microvm-identifier "$id"; done
      for i in $(seq 30); do [ -z "$(active)" ] && break; sleep 5; done
    EOT
  }

  depends_on = [aws_iam_role_policy.microvm_build]
}
