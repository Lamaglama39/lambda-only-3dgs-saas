### API(Web Functions)

data "archive_file" "api" {
  type        = "zip"
  source_file = "${path.module}/../build/api/index.js"
  output_path = "${path.module}/../build/api.zip"
}

resource "aws_s3_object" "api" {
  bucket = aws_s3_bucket.this["artifacts"].id
  key    = "web-function/api.zip"
  source = data.archive_file.api.output_path
  etag   = data.archive_file.api.output_md5

  # リビジョンはオブジェクトのバージョンを指すので、バージョニングを有効にしてから置く。
  depends_on = [aws_s3_bucket_versioning.artifacts]
}

resource "aws_lambdaweb_function" "api" {
  function_name = "${var.name_prefix}-api"
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/lambda/web/${aws_lambdaweb_function.api.function_name}"
  retention_in_days = 7
}

# Web Functionsが最初に書くリージョン内のロググループ。自動作成に任せると保持期間なしでdestroy後も残るため、先に作る。
resource "aws_cloudwatch_log_group" "api_local" {
  name              = "${aws_cloudwatch_log_group.api.name}.local"
  retention_in_days = 7
}

resource "aws_lambdaweb_function_revision" "api" {
  function_name = aws_lambdaweb_function.api.function_name

  build_config {
    runtime_config {
      runtime = "nodejs24.x"
    }

    code_config {
      s3_object {
        bucket     = aws_s3_object.api.bucket
        key        = aws_s3_object.api.key
        version_id = aws_s3_object.api.version_id
      }
    }
  }

  service_config {
    execution_role_arn = aws_iam_role.api.arn
    timeout_seconds    = 30

    environment_variables = {
      TABLE_NAME                    = aws_dynamodb_table.scenes.name
      SHARES_TABLE_NAME             = aws_dynamodb_table.shares.name
      BUCKET_NAME                   = aws_s3_bucket.this["data"].id
      USER_POOL_ID                  = aws_cognito_user_pool.this.id
      WEB_BUCKET_NAME               = aws_s3_bucket.this["web"].id
      MICROVM_IMAGE_ARN             = aws_cloudformation_stack.microvm_image.outputs["ImageArn"]
      MICROVM_ROLE_ARN              = aws_iam_role.microvm.arn
      MICROVM_INGRESS_CONNECTOR_ARN = local.network_connectors.ingress
      MICROVM_EGRESS_CONNECTOR_ARN  = local.network_connectors.egress
      SESSION_PORT                  = "8080"
      # セッションのコードの版。違う版で起動したMicroVMは、APIが止めて起動し直す。
      SESSION_CODE    = aws_s3_object.session.key
      TRAIN_MAX_STEPS = tostring(var.train_max_steps)
    }

    telemetry_config {
      logging_config {
        log_group = aws_cloudwatch_log_group.api.name
      }
    }
  }

  # リビジョンは変更できないので、設定やコードが変わると作り直す。新しいものを先に作ってから古いものを消す。
  lifecycle {
    create_before_destroy = true
  }

  depends_on = [aws_iam_role_policy.api, aws_s3_bucket_policy.this["artifacts"]]
}

resource "aws_lambdaweb_function_endpoint" "api" {
  function_name = aws_lambdaweb_function.api.function_name
  endpoint_name = "app"
  endpoint_type = "HomeRegion"
  # CloudFrontのOACが署名したリクエストだけを受け付ける。利用者の認証はアプリでCognitoのJWTを検証する。
  auth_type            = "IamAuth"
  auto_deployment_mode = "LatestRevision"

  scaling_config {
    max_environments = 4
  }

  # エンドポイントはリビジョンがないと作れない。リビジョンがCognitoのクライアントに依存すると、CloudFront(コールバックURL)と
  # 循環するため、APIはクライアントIDを環境変数でなくconfig.jsonから読む。
  depends_on = [aws_lambdaweb_function_revision.api]
}

resource "aws_lambdaweb_resource_policy" "api" {
  resource_arn = aws_lambdaweb_function.api.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontOAC"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "lambda:InvokeWebFunctionEndpoint"
      Resource  = aws_lambdaweb_function_endpoint.api.arn
      Condition = { StringEquals = { "aws:SourceArn" = aws_cloudfront_distribution.this.arn } }
    }]
  })
}

### 画面(静的ファイル)。make buildでapps/web/distを作ってから使う。

locals {
  web_dist = "${path.module}/../apps/web/dist"
  # config.jsonはローカル用のもの(apps/web/public)なので置かず、Terraformで作ったものを置く。
  web_files = setsubtract(fileset(local.web_dist, "**"), ["config.json"])
  content_types = {
    html = "text/html"
    js   = "text/javascript"
    css  = "text/css"
    json = "application/json"
    svg  = "image/svg+xml"
    png  = "image/png"
    wasm = "application/wasm"
  }
}

resource "aws_s3_object" "web" {
  for_each = local.web_files

  bucket       = aws_s3_bucket.this["web"].id
  key          = each.value
  source       = "${local.web_dist}/${each.value}"
  etag         = filemd5("${local.web_dist}/${each.value}")
  content_type = lookup(local.content_types, reverse(split(".", each.value))[0], "application/octet-stream")
  # ファイル名にハッシュが付くassets/は長くキャッシュし、index.htmlは毎回確認させる。
  cache_control = startswith(each.value, "assets/") ? "public, max-age=31536000, immutable" : "no-cache"
}

resource "aws_s3_object" "web_config" {
  bucket        = aws_s3_bucket.this["web"].id
  key           = "config.json"
  content_type  = "application/json"
  cache_control = "no-cache"
  content = jsonencode({
    cognitoDomain = "https://${aws_cognito_user_pool_domain.this.domain}.auth.${var.aws_region}.amazoncognito.com"
    clientId      = aws_cognito_user_pool_client.web.id
  })
}
