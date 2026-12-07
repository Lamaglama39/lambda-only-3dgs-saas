### 学習関数(Lambda Managed Instances、GPU)

resource "aws_lambda_capacity_provider" "gpu" {
  name = "${var.name_prefix}-gpu"

  vpc_config {
    subnet_ids         = aws_subnet.gpu[*].id
    security_group_ids = [aws_security_group.gpu.id]
  }

  permissions_config {
    capacity_provider_operator_role_arn = aws_iam_role.operator.arn
  }

  instance_requirements {
    architectures          = ["x86_64"]
    allowed_instance_types = [var.gpu_instance_type]
  }

  capacity_provider_scaling_config {
    scaling_mode   = "Auto"
    max_vcpu_count = var.max_vcpu_count
  }

  depends_on = [
    aws_cloudwatch_log_group.capacity_provider,
    aws_iam_role_policy_attachment.operator,
    aws_route_table_association.gpu,
  ]
}

# キャパシティプロバイダーのシステムログ用にLambdaが自動で作るロググループ。
# 自動作成に任せると保持期間なしでdestroy後も残るため、先にTerraformで作っておく。
resource "aws_cloudwatch_log_group" "capacity_provider" {
  name              = "/aws/lambda/capacity-provider/${var.name_prefix}-gpu"
  retention_in_days = 7
}

# shortcut: aws_lambda_functionは最初のバージョンの発行前にスケーリング設定を渡せない。既定の最小3実行環境
# (g6.xlarge 3台)を起動しようとして、GPUのクォータが1台分だとActiveにならないため、作成時にFunctionScalingConfigを
# 渡せるCloudFormationで関数を作る。プロバイダーが対応したら置き換える。
resource "aws_cloudformation_stack" "train" {
  count = var.deploy_gpu_function ? 1 : 0

  name = "${var.name_prefix}-train-function"

  template_body = jsonencode({
    AWSTemplateFormatVersion = "2010-09-09"
    Resources = {
      Function = {
        Type = "AWS::Lambda::Function"
        Properties = {
          FunctionName  = local.function_names.train
          Role          = aws_iam_role.function["train"].arn
          PackageType   = "Image"
          Code          = { ImageUri = local.image_uris["train"] }
          Architectures = ["x86_64"]
          # g6.xlarge(4 vCPU / 16 GiB)はOS用に1 vCPU / 1 GBが予約されるため、1台に1実行環境が収まるサイズにする。
          MemorySize = 8192
          # 学習は75分で打ち切る。アップロードとcallbackの送信を含めて90分。
          Timeout = 90 * 60
          CapacityProviderConfig = {
            LambdaManagedInstancesCapacityProviderConfig = {
              CapacityProviderArn                  = aws_lambda_capacity_provider.gpu.arn
              ExecutionEnvironmentMemoryGiBPerVCpu = 4
              # 1回の学習でGPUを使い切るので、実行環境あたりの同時実行は1にする。
              PerExecutionEnvironmentMaxConcurrency = 1
            }
          }
          AcceleratorConfig = { AcceleratorMemorySize = 24 }
          # LMIの関数はバージョンを発行しないと実行環境が起動しない。
          PublishToLatestPublished = true
          # 使わないときはインスタンスを0台にする(scale to zero)。
          FunctionScalingConfig = { MinExecutionEnvironments = 0, MaxExecutionEnvironments = 1 }
          Environment = {
            Variables = merge(local.pipeline_environment, {
              MAX_STEPS           = tostring(var.train_max_steps)
              TIME_BUDGET_SECONDS = tostring(75 * 60)
            })
          }
          LoggingConfig = { LogFormat = "JSON", LogGroup = aws_cloudwatch_log_group.function["train"].name }
        }
      }
    }
  })

  # GPUインスタンスの起動と数GBのイメージの取得を待つ。
  timeouts {
    create = "60m"
    update = "60m"
    delete = "60m"
  }

  depends_on = [aws_ecr_repository_policy.this, aws_iam_role_policy.function]
}

# 失敗はcallbackで返すので、非同期呼び出しの再試行はしない(同じcallbackで学習をやり直さない)。
# インスタンスが0台から起動するまで待てるよう、イベントの保持は既定の最大(6時間)にする。
resource "aws_lambda_function_event_invoke_config" "train" {
  count = var.deploy_gpu_function ? 1 : 0

  function_name                = local.function_names.train
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 6 * 60 * 60

  depends_on = [aws_cloudformation_stack.train]
}
