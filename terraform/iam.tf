locals {
  data_arn  = aws_s3_bucket.this["data"].arn
  table_arn = aws_dynamodb_table.scenes.arn
  orchestrator_arns = [
    "${local.lambda_arn}:function:${local.function_names.orchestrator}",
    "${local.lambda_arn}:function:${local.function_names.orchestrator}:*",
  ]

  # 関数ごとの権限。ログの書き込みは全関数に共通で付ける。
  function_statements = {
    start = [
      { actions = ["dynamodb:UpdateItem"], resources = [local.table_arn] },
      { actions = ["lambda:InvokeFunction"], resources = [aws_lambda_alias.orchestrator.arn] },
    ]
    orchestrator = [
      { actions = ["dynamodb:UpdateItem"], resources = [local.table_arn] },
      { actions = ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState"], resources = [local.orchestrator_arns[1]] },
      {
        actions = ["lambda:InvokeFunction"]
        resources = flatten([for name in ["extract", "sfm", "convert", "train"] : [
          "${local.lambda_arn}:function:${local.function_names[name]}",
          "${local.lambda_arn}:function:${local.function_names[name]}:*",
        ]])
      },
    ]
    extract = [
      { actions = ["s3:GetObject"], resources = ["${local.data_arn}/uploads/*"] },
      { actions = ["s3:PutObject"], resources = ["${local.data_arn}/work/*", "${local.data_arn}/scenes/*/output/thumbnail.jpg"] },
    ]
    sfm = [
      { actions = ["s3:ListBucket"], resources = [local.data_arn], prefix = "work/*" },
      { actions = ["s3:GetObject", "s3:PutObject"], resources = ["${local.data_arn}/work/*"] },
    ]
    train = [
      { actions = ["s3:ListBucket"], resources = [local.data_arn], prefix = "work/*" },
      { actions = ["s3:GetObject"], resources = ["${local.data_arn}/work/*"] },
      { actions = ["s3:PutObject"], resources = ["${local.data_arn}/scenes/*/output/scene.ply"] },
      { actions = ["dynamodb:UpdateItem"], resources = [local.table_arn] },
      {
        actions   = ["lambda:SendDurableExecutionCallbackSuccess", "lambda:SendDurableExecutionCallbackFailure", "lambda:SendDurableExecutionCallbackHeartbeat"]
        resources = local.orchestrator_arns
      },
    ]
    convert = [
      { actions = ["s3:GetObject"], resources = ["${local.data_arn}/scenes/*/output/scene.ply"] },
      { actions = ["s3:PutObject"], resources = ["${local.data_arn}/scenes/*/output/scene.sog"] },
    ]
  }
}

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

### パイプラインの関数の実行ロール

resource "aws_iam_role" "function" {
  for_each = local.function_names

  name               = "${each.value}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

# 関数ごとに文の数や属性が違い、mapの値の型をそろえられないので、キーの集合で回す。
data "aws_iam_policy_document" "function" {
  for_each = toset(keys(local.function_statements))

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.function[each.key].arn}:*"]
  }

  dynamic "statement" {
    for_each = local.function_statements[each.key]

    content {
      actions   = statement.value.actions
      resources = statement.value.resources

      dynamic "condition" {
        for_each = try([statement.value.prefix], [])

        content {
          test     = "StringLike"
          variable = "s3:prefix"
          values   = [condition.value]
        }
      }
    }
  }
}

resource "aws_iam_role_policy" "function" {
  for_each = toset(keys(local.function_statements))

  name   = "${local.function_names[each.key]}-policy"
  role   = aws_iam_role.function[each.key].id
  policy = data.aws_iam_policy_document.function[each.key].json
}

### APIのWeb Functionの実行ロール

resource "aws_iam_role" "api" {
  name               = "${var.name_prefix}-api-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "api" {
  # Web Functionsはリージョン内の<名前>.localのロググループに書いてから、名前のロググループへ集約する。
  # .localに書く権限がないと、どちらにもログが出ない。
  statement {
    sid     = "Logs"
    actions = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [
      aws_cloudwatch_log_group.api.arn,
      "${aws_cloudwatch_log_group.api.arn}:*",
      aws_cloudwatch_log_group.api_local.arn,
      "${aws_cloudwatch_log_group.api_local.arn}:*",
    ]
  }

  statement {
    sid       = "Scenes"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [local.table_arn, "${local.table_arn}/index/byOwner"]
  }

  statement {
    sid       = "Shares"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.shares.arn, "${aws_dynamodb_table.shares.arn}/index/byUser"]
  }

  # 共有する相手をメールアドレスから探し、参加者のメールアドレスを引く(アクセストークンにはメールアドレスがない)。
  statement {
    sid       = "FindUsers"
    actions   = ["cognito-idp:ListUsers"]
    resources = [aws_cognito_user_pool.this.arn]
  }

  # 署名付きPOSTで動画とビューアのサムネイルを受け取る。署名付きURLで.sog、ダウンロード用の.ply、サムネイルを配る。
  statement {
    sid     = "SignUploadsAndDownloads"
    actions = ["s3:PutObject", "s3:GetObject"]
    resources = [
      "${local.data_arn}/uploads/*",
      "${local.data_arn}/scenes/*/output/*.sog",
      "${local.data_arn}/scenes/*/output/scene.ply",
      "${local.data_arn}/scenes/*/output/thumbnail.jpg",
      "${local.data_arn}/scenes/*/output/preview.jpg",
    ]
  }

  statement {
    sid       = "DeleteScenes"
    actions   = ["s3:ListBucket"]
    resources = [local.data_arn]
  }

  # CognitoのクライアントIDを画面と同じconfig.jsonから読む。
  statement {
    sid       = "ReadWebConfig"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.this["web"].arn}/config.json"]
  }

  statement {
    sid       = "DeleteSceneObjects"
    actions   = ["s3:DeleteObject"]
    resources = ["${local.data_arn}/uploads/*", "${local.data_arn}/work/*", "${local.data_arn}/scenes/*"]
  }

  # shortcut: MicroVMのARNはRunMicrovmで決まるため、リソースを絞っていない。タグでの条件が使えれば絞る。
  statement {
    sid       = "Sessions"
    actions   = ["lambda:RunMicrovm", "lambda:GetMicrovm", "lambda:TerminateMicrovm", "lambda:CreateMicrovmAuthToken"]
    resources = ["*"]
  }

  # RunMicrovmでネットワークコネクター(受信のHTTPと外向きのインターネット)を渡すのに必要。
  statement {
    sid       = "PassNetworkConnectors"
    actions   = ["lambda:PassNetworkConnector"]
    resources = [local.network_connectors.ingress, local.network_connectors.egress]
  }

  statement {
    sid       = "PassMicrovmRole"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.microvm.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "api" {
  name   = "${var.name_prefix}-api-policy"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api.json
}

### 共同編集のMicroVM(実行時)のロール

resource "aws_iam_role" "microvm" {
  name               = "${var.name_prefix}-session-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "microvm" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${local.data_arn}/scenes/*/output/scene.ply", "${local.data_arn}/scenes/*/output/session-ops.json"]
  }

  statement {
    actions   = ["s3:PutObject"]
    resources = ["${local.data_arn}/scenes/*/output/edited.sog", "${local.data_arn}/scenes/*/output/session-ops.json"]
  }

  # 操作の履歴がまだないときに、NoSuchKey(AccessDeniedではなく)を受け取るため。
  statement {
    actions   = ["s3:ListBucket"]
    resources = [local.data_arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["scenes/*"]
    }
  }

  statement {
    actions   = ["dynamodb:UpdateItem"]
    resources = [local.table_arn]
  }
}

resource "aws_iam_role_policy" "microvm" {
  name   = "${var.name_prefix}-session-policy"
  role   = aws_iam_role.microvm.id
  policy = data.aws_iam_policy_document.microvm.json
}

### MicroVMのイメージをビルドするロール

resource "aws_iam_role" "microvm_build" {
  name               = "${var.name_prefix}-session-build-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "microvm_build" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.this["artifacts"].arn}/microvm/*"]
  }

  statement {
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.microvm.arn}:*"]
  }
}

resource "aws_iam_role_policy" "microvm_build" {
  name   = "${var.name_prefix}-session-build-policy"
  role   = aws_iam_role.microvm_build.id
  policy = data.aws_iam_policy_document.microvm_build.json
}

### キャパシティプロバイダーがEC2インスタンスを管理するためのオペレーターロール

data "aws_iam_policy_document" "operator_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }

    # 他アカウントからの混乱した代理(confused deputy)を防ぐ。
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "operator" {
  name               = "${var.name_prefix}-operator-role"
  assume_role_policy = data.aws_iam_policy_document.operator_trust.json
}

resource "aws_iam_role_policy_attachment" "operator" {
  role       = aws_iam_role.operator.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/AWSLambdaManagedEC2ResourceOperator"
}

### CodeBuildのサービスロール

data "aws_iam_policy_document" "codebuild_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["codebuild.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }

    # aws_codebuild_project.image[*].arnを参照すると循環するため、ARNを組み立てて指定する。
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${local.partition}:codebuild:${var.aws_region}:${local.account_id}:project/${var.name_prefix}-*-image"]
    }
  }
}

resource "aws_iam_role" "codebuild" {
  name               = "${var.name_prefix}-codebuild-role"
  assume_role_policy = data.aws_iam_policy_document.codebuild_trust.json
}

data "aws_iam_policy_document" "codebuild" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.codebuild.arn}:*"]
  }

  statement {
    sid       = "ReadSource"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.this["artifacts"].arn}/codebuild/*"]
  }

  # CodeBuildがS3ソースのバケットを確認するために使う。
  statement {
    sid       = "SourceBucketIdentity"
    actions   = ["s3:GetBucketAcl", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.this["artifacts"].arn]
  }

  # GetAuthorizationTokenはリソースを絞れないAPI。
  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid = "EcrPush"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [for repo in aws_ecr_repository.this : repo.arn]
  }
}

resource "aws_iam_role_policy" "codebuild" {
  name   = "${var.name_prefix}-codebuild-policy"
  role   = aws_iam_role.codebuild.id
  policy = data.aws_iam_policy_document.codebuild.json
}
