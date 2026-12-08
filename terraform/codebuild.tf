### コンテナイメージのビルド。ソースをzipにしてS3に置き、CodeBuildでビルドしてECRにpushする。
### CodeBuildはデプロイ時だけ使い、システムの実行時には使わない(Lambda縛りの例外)。

data "archive_file" "image_source" {
  for_each = local.images

  type        = "zip"
  source_dir  = "${path.module}/../apps/${each.value.source_dir}"
  output_path = "${path.module}/../build/source-${each.key}.zip"
  excludes    = [".venv", ".venv/**", "node_modules", "node_modules/**", "tests", "tests/**", "test", "test/**", "**/__pycache__/**", ".pytest_cache/**", ".ruff_cache/**"]
}

locals {
  # ソースが変わるたびに新しいタグでビルドする(リポジトリはIMMUTABLE)。
  image_tags = { for k, v in data.archive_file.image_source : k => substr(v.output_sha256, 0, 12) }

  buildspec = <<-EOT
    version: 0.2
    phases:
      pre_build:
        commands:
          - aws ecr get-login-password --region "$AWS_DEFAULT_REGION" | docker login --username AWS --password-stdin "$${REPOSITORY_URI%%/*}"
      build:
        on-failure: ABORT
        commands:
          # applyが待っている間に認証が切れると、次のapplyで同じタグをもう一度ビルドする。リポジトリはIMMUTABLEで
          # pushが失敗するので(学習のイメージは約90分かけた後に)、すでにあるタグはビルドもpushもしない。
          # LambdaはOCIのimage index(attestation付き)を受け付けないため、provenanceを無効にして単一マニフェストにする。
          # 学習のイメージは、土台(base.Dockerfile、タグはBASE_TAG)がまだなければ先にビルドしてpushする。
          - if [ -n "$BASE_TAG" ] && ! docker manifest inspect "$REPOSITORY_URI:$BASE_TAG" > /dev/null 2>&1; then docker build --provenance=false --platform linux/amd64 --build-arg BASE_IMAGE="$BASE_IMAGE" -f base.Dockerfile -t "$REPOSITORY_URI:$BASE_TAG" . && docker push "$REPOSITORY_URI:$BASE_TAG"; fi
          - docker manifest inspect "$REPOSITORY_URI:$IMAGE_TAG" > /dev/null 2>&1 || docker build --provenance=false --platform linux/amd64 --build-arg BASE_IMAGE="$BASE_IMAGE" --build-arg TRAIN_BASE="$REPOSITORY_URI:$BASE_TAG" -t "$REPOSITORY_URI:$IMAGE_TAG" .
      post_build:
        commands:
          - docker manifest inspect "$REPOSITORY_URI:$IMAGE_TAG" > /dev/null 2>&1 || docker push "$REPOSITORY_URI:$IMAGE_TAG"
  EOT
}

resource "aws_s3_object" "image_source" {
  for_each = local.images

  bucket = aws_s3_bucket.this["artifacts"].id
  key    = "codebuild/${each.key}-${local.image_tags[each.key]}.zip"
  source = data.archive_file.image_source[each.key].output_path
  etag   = data.archive_file.image_source[each.key].output_md5
}

resource "aws_cloudwatch_log_group" "codebuild" {
  name              = "/aws/codebuild/${var.name_prefix}-image-build"
  retention_in_days = 7
}

resource "aws_codebuild_project" "image" {
  for_each = local.images

  name          = "${var.name_prefix}-${each.key}-image"
  service_role  = aws_iam_role.codebuild.arn
  build_timeout = 180

  source {
    type      = "S3"
    location  = "${aws_s3_bucket.this["artifacts"].id}/${aws_s3_object.image_source[each.key].key}"
    buildspec = local.buildspec
  }

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = each.value.compute_type
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"
    # docker buildのために必要。
    privileged_mode = true

    environment_variable {
      name  = "REPOSITORY_URI"
      value = aws_ecr_repository.this[each.key].repository_url
    }

    environment_variable {
      name  = "IMAGE_TAG"
      value = local.image_tags[each.key]
    }

    environment_variable {
      name  = "BASE_IMAGE"
      value = each.value.base_image
    }

    dynamic "environment_variable" {
      for_each = each.value.base_tag == null ? [] : [each.value.base_tag]

      content {
        name  = "BASE_TAG"
        value = environment_variable.value
      }
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name  = aws_cloudwatch_log_group.codebuild.name
      stream_name = each.key
    }
  }

  depends_on = [aws_iam_role_policy.codebuild]
}

action "aws_codebuild_start_build" "image" {
  for_each = local.images

  config {
    project_name = aws_codebuild_project.image[each.key].name
    timeout      = 10800
  }
}

# ロールのポリシーを作った直後にビルドを始めると、IAMの反映が間に合わずログストリームを作れずに失敗するため待つ。
resource "time_sleep" "codebuild_iam" {
  create_duration = "30s"

  triggers = {
    policy = aws_iam_role_policy.codebuild.policy
  }
}

# ソースが変わったときだけビルドする。before_*にしておくと、ビルドが終わるまで後続(イメージを使う関数)が待つ。
resource "terraform_data" "image_build" {
  for_each = local.images

  input = local.image_tags[each.key]

  lifecycle {
    action_trigger {
      events  = [before_create, before_update]
      actions = [action.aws_codebuild_start_build.image[each.key]]
    }
  }

  depends_on = [aws_codebuild_project.image, time_sleep.codebuild_iam]
}

data "aws_ecr_image" "this" {
  for_each = local.images

  repository_name = aws_ecr_repository.this[each.key].name
  image_tag       = terraform_data.image_build[each.key].output
}

locals {
  image_uris = { for k, v in data.aws_ecr_image.this : k => "${aws_ecr_repository.this[k].repository_url}@${v.image_digest}" }
}
