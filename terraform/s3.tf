locals {
  buckets = {
    # 動画と処理の中間・最終成果物
    data = "${var.name_prefix}-data-${local.account_id}-${var.aws_region}"
    # 画面の静的ファイル(CloudFrontのOAC経由でのみ読む)
    web = "${var.name_prefix}-web-${local.account_id}-${var.aws_region}"
    # Web FunctionsとMicroVMのzip、CodeBuildのソース。Web Functionsはバージョニングされたバケットを求める。
    artifacts = "${var.name_prefix}-artifacts-${local.account_id}-${var.aws_region}"
  }
}

resource "aws_s3_bucket" "this" {
  for_each = local.buckets

  bucket = each.value
  # デモ用のため、オブジェクトが残っていてもdestroyで削除できるようにする。
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each = aws_s3_bucket.this

  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.this["artifacts"].id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data" {
  bucket = aws_s3_bucket.this["data"].id

  # 動画とフレーム、SfMの結果は学習が終われば要らない。
  dynamic "rule" {
    for_each = toset(["uploads/", "work/"])

    content {
      id     = "expire-${trimsuffix(rule.value, "/")}"
      status = "Enabled"

      filter {
        prefix = rule.value
      }

      expiration {
        days = 7
      }
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.this["artifacts"].id

  rule {
    id     = "expire-noncurrent"
    status = "Enabled"

    filter {}

    # 過去のリビジョンに戻せるよう、古いバージョンは30日残す。
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }

  depends_on = [aws_s3_bucket_versioning.artifacts]
}

# ブラウザから署名付きPOSTで動画を直接アップロードし、署名付きURLで.sogを読むため。
resource "aws_s3_bucket_cors_configuration" "data" {
  bucket = aws_s3_bucket.this["data"].id

  cors_rule {
    allowed_methods = ["POST", "GET"]
    allowed_origins = compact(concat(local.web_origins, [var.local_dev_origin]))
    allowed_headers = ["*"]
    max_age_seconds = 3600
  }
}

data "aws_iam_policy_document" "bucket" {
  for_each = aws_s3_bucket.this

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [each.value.arn, "${each.value.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # Web Functionsのリビジョンを作るとき、Lambdaのサービスプリンシパルがzipを読む。
  dynamic "statement" {
    for_each = each.key == "artifacts" ? [1] : []

    content {
      sid       = "AllowLambdaWebFunctionCode"
      actions   = ["s3:GetObject", "s3:GetObjectVersion"]
      resources = ["${each.value.arn}/web-function/*"]

      principals {
        type        = "Service"
        identifiers = ["lambda.amazonaws.com"]
      }

      condition {
        test     = "StringEquals"
        variable = "aws:SourceAccount"
        values   = [local.account_id]
      }
    }
  }
}

# webバケットのポリシーだけはCloudFrontに依存するので分ける。まとめると、artifactsバケットのポリシーを待つ
# Web Functionsのリビジョンを介して、CloudFront -> エンドポイント -> リビジョンと循環する。
data "aws_iam_policy_document" "web_bucket" {
  source_policy_documents = [data.aws_iam_policy_document.bucket["web"].json]

  statement {
    sid       = "AllowCloudFrontOAC"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.this["web"].arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = [aws_cloudfront_distribution.this.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  for_each = { for k, v in aws_s3_bucket.this : k => v if k != "web" }

  bucket = each.value.id
  policy = data.aws_iam_policy_document.bucket[each.key].json

  depends_on = [aws_s3_bucket_public_access_block.this]
}

resource "aws_s3_bucket_policy" "web" {
  bucket = aws_s3_bucket.this["web"].id
  policy = data.aws_iam_policy_document.web_bucket.json

  depends_on = [aws_s3_bucket_public_access_block.this]
}

# 動画のアップロードを起点にパイプラインを始める。
resource "aws_s3_bucket_notification" "data" {
  bucket = aws_s3_bucket.this["data"].id

  lambda_function {
    lambda_function_arn = aws_lambda_function.start.arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "uploads/"
    filter_suffix       = "/video"
  }

  depends_on = [aws_lambda_permission.start_from_s3]
}
