### CloudFrontに付けるWAF。画面とAPIはここを通る(MicroVMのWebSocketとS3の署名付きURLは通らない)。

data "http" "my_ip" {
  count = var.allow_my_ip ? 1 : 0
  url   = "https://checkip.amazonaws.com"
}

locals {
  allowed_cidrs = concat(var.allowed_cidrs, [for response in data.http.my_ip : "${chomp(response.response_body)}/32"])
  # SQLは使わない(DynamoDB)、OSのコマンドは実行しない、VPNの利用者は止めたくないため、その種類のルールは選ばない。
  waf_managed_rules = [
    "AWSManagedRulesAmazonIpReputationList",
    "AWSManagedRulesCommonRuleSet",
    "AWSManagedRulesKnownBadInputsRuleSet",
  ]
}

resource "aws_wafv2_ip_set" "allowed" {
  count    = length(local.allowed_cidrs) > 0 ? 1 : 0
  provider = aws.us_east_1

  name               = "${var.name_prefix}-allowed"
  scope              = "CLOUDFRONT"
  ip_address_version = "IPV4"
  addresses          = local.allowed_cidrs
}

resource "aws_wafv2_web_acl" "this" {
  provider = aws.us_east_1

  name  = "${var.name_prefix}-web"
  scope = "CLOUDFRONT"

  default_action {
    allow {}
  }

  # 許可リスト以外を先に止める。許可したIPからのリクエストにも、後のマネージドルールは効く。
  dynamic "rule" {
    for_each = aws_wafv2_ip_set.allowed
    content {
      name     = "BlockOutsideAllowedIps"
      priority = 0

      action {
        block {}
      }

      statement {
        not_statement {
          statement {
            ip_set_reference_statement {
              arn = rule.value.arn
            }
          }
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "${var.name_prefix}-block-outside-allowed-ips"
        sampled_requests_enabled   = true
      }
    }
  }

  dynamic "rule" {
    for_each = local.waf_managed_rules
    content {
      name     = rule.value
      priority = 10 + rule.key

      override_action {
        none {}
      }

      statement {
        managed_rule_group_statement {
          name        = rule.value
          vendor_name = "AWS"
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "${var.name_prefix}-${rule.value}"
        sampled_requests_enabled   = true
      }
    }
  }

  # 画面は処理中に5秒ごとに状態を取る(5分で60回)。その十数倍を超えたら止める。
  rule {
    name     = "RateLimitPerIp"
    priority = 20

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit              = 1000
        aggregate_key_type = "IP"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-rate-limit"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name_prefix}-web"
    sampled_requests_enabled   = true
  }
}
