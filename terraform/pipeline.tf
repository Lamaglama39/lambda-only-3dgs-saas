### パイプラインの関数(GPUの学習関数はgpu.tf)

resource "aws_cloudwatch_log_group" "function" {
  for_each = local.function_names

  name              = "/aws/lambda/${each.value}"
  retention_in_days = 7
}

# startとorchestratorのzip。make buildでbuild/pipeline-zipに依存とソースを置いてから使う。
data "archive_file" "pipeline_zip" {
  type        = "zip"
  source_dir  = "${path.module}/../build/pipeline-zip"
  output_path = "${path.module}/../build/pipeline.zip"
}

locals {
  pipeline_environment = {
    TABLE_NAME  = aws_dynamodb_table.scenes.name
    BUCKET_NAME = aws_s3_bucket.this["data"].id
  }
}

resource "aws_lambda_function" "start" {
  function_name    = local.function_names.start
  role             = aws_iam_role.function["start"].arn
  runtime          = "python3.13"
  architectures    = ["arm64"]
  handler          = "start.handler"
  filename         = data.archive_file.pipeline_zip.output_path
  source_code_hash = data.archive_file.pipeline_zip.output_base64sha256
  timeout          = 30
  memory_size      = 256

  environment {
    variables = merge(local.pipeline_environment, {
      ORCHESTRATOR_FUNCTION = aws_lambda_alias.orchestrator.arn
    })
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.function["start"].name
  }
}

resource "aws_lambda_permission" "start_from_s3" {
  statement_id   = "AllowS3Invoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.start.function_name
  principal      = "s3.amazonaws.com"
  source_arn     = aws_s3_bucket.this["data"].arn
  source_account = local.account_id
}

resource "aws_lambda_function" "orchestrator" {
  function_name    = local.function_names.orchestrator
  role             = aws_iam_role.function["orchestrator"].arn
  runtime          = "python3.13"
  architectures    = ["arm64"]
  handler          = "orchestrator.handler"
  filename         = data.archive_file.pipeline_zip.output_path
  source_code_hash = data.archive_file.pipeline_zip.output_base64sha256
  timeout          = 900
  memory_size      = 512
  # durable functionsは、バージョンかエイリアスを指定して呼び出す必要がある。
  publish = true

  durable_config {
    # extract(15分)、sfm(30分)、学習の順番待ちと学習(最大8時間)、convert(15分)が収まる長さ。
    execution_timeout = 9 * 60 * 60
    retention_period  = 7
  }

  environment {
    variables = merge(local.pipeline_environment, {
      EXTRACT_FUNCTION         = aws_lambda_function.image["extract"].arn
      SFM_FUNCTION             = aws_lambda_function.image["sfm"].arn
      CONVERT_FUNCTION         = aws_lambda_function.image["convert"].arn
      TRAIN_FUNCTION           = local.function_names.train
      TRAIN_FUNCTION_QUALIFIER = "$LATEST.PUBLISHED"
    })
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.function["orchestrator"].name
  }
}

resource "aws_lambda_alias" "orchestrator" {
  name             = "live"
  function_name    = aws_lambda_function.orchestrator.function_name
  function_version = aws_lambda_function.orchestrator.version
}

locals {
  image_functions = {
    extract = {
      image     = "pipeline"
      command   = ["extract.handler"]
      memory    = 4096
      timeout   = 900
      ephemeral = 4096
    }
    sfm = {
      image   = "pipeline"
      command = ["sfm.handler"]
      # COLMAPの特徴点抽出とマッピングはCPUの数で速くなる。10 GBで6 vCPUになる。
      memory    = 10240
      timeout   = 1800
      ephemeral = 4096
    }
    convert = {
      image     = "convert"
      command   = ["src/index.handler"]
      memory    = 4096
      timeout   = 900
      ephemeral = 4096
    }
  }
}

resource "aws_lambda_function" "image" {
  for_each = local.image_functions

  function_name = local.function_names[each.key]
  role          = aws_iam_role.function[each.key].arn
  package_type  = "Image"
  image_uri     = local.image_uris[each.value.image]
  architectures = ["x86_64"]
  memory_size   = each.value.memory
  timeout       = each.value.timeout

  image_config {
    command = each.value.command
  }

  ephemeral_storage {
    size = each.value.ephemeral
  }

  environment {
    variables = local.pipeline_environment
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.function[each.key].name
  }

  depends_on = [aws_ecr_repository_policy.this]
}
