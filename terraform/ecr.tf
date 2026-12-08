locals {
  # イメージごとのビルドの設定。functionsは、そのイメージからイメージを取得してよい関数。
  images = {
    pipeline = {
      source_dir   = "pipeline"
      base_image   = var.python_base_image
      base_tag     = null
      compute_type = "BUILD_GENERAL1_MEDIUM"
      functions    = [local.function_names.extract, local.function_names.sfm]
    }
    train = {
      source_dir = "train"
      base_image = var.python_base_image
      # 土台(apps/train/base.Dockerfile)のタグ。土台と依存が変わったときだけ、gsplatのコンパイル(約90分)をやり直す。
      base_tag = "base-${substr(sha256(join(",", [for f in ["base.Dockerfile", "requirements-torch.txt", "requirements-extra.txt"] : filesha256("${path.module}/../apps/train/${f}")])), 0, 12)}"
      # gsplatのCUDA拡張のコンパイルにメモリを使うためLARGE(15 GB)。
      compute_type = "BUILD_GENERAL1_LARGE"
      functions    = [local.function_names.train]
    }
    convert = {
      source_dir   = "convert"
      base_image   = var.node_base_image
      base_tag     = null
      compute_type = "BUILD_GENERAL1_MEDIUM"
      functions    = [local.function_names.convert]
    }
  }
}

resource "aws_ecr_repository" "this" {
  for_each = local.images

  name = "${var.name_prefix}-${each.key}"

  # 同じタグで中身を差し替えられないようにする。タグにはソースのハッシュを使う。
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each = aws_ecr_repository.this

  repository = each.value.name
  # 土台(base-)は学習のイメージのビルドで使い続けるので、別の規則で残す。上の規則に当たったイメージは下の規則で消えない。
  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep the latest 3 base images"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["base-"]
          countType     = "imageCountMoreThan"
          countNumber   = 3
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Keep the latest 5 images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 5
        }
        action = { type = "expire" }
      },
    ]
  })
}

# イメージを使う関数(バージョン付きARNを含む)にだけ取得を許可する。
# 未設定だと関数の作成時にLambdaがリポジトリポリシーを書き換え、Terraformの管理外の差分になる。
data "aws_iam_policy_document" "ecr_lambda_pull" {
  for_each = local.images

  statement {
    sid     = "LambdaECRImageRetrievalPolicy"
    actions = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }

    condition {
      test     = "StringLike"
      variable = "aws:sourceArn"
      values   = flatten([for name in each.value.functions : ["${local.lambda_arn}:function:${name}", "${local.lambda_arn}:function:${name}:*"]])
    }
  }
}

resource "aws_ecr_repository_policy" "this" {
  for_each = aws_ecr_repository.this

  repository = each.value.name
  policy     = data.aws_iam_policy_document.ecr_lambda_pull[each.key].json
}
