data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

# GPUインスタンスはすべてのAZで提供されているとは限らない(東京の1dではg6が未提供)。
# 提供されていないAZのサブネットを含めるとキャパシティプロバイダーの作成に失敗するため、提供AZから選ぶ。
data "aws_ec2_instance_type_offerings" "gpu" {
  location_type = "availability-zone"

  filter {
    name   = "instance-type"
    values = [var.gpu_instance_type]
  }
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  azs        = sort(data.aws_ec2_instance_type_offerings.gpu.locations)
  lambda_arn = "arn:${local.partition}:lambda:${var.aws_region}:${local.account_id}"

  function_names = {
    start        = "${var.name_prefix}-start"
    orchestrator = "${var.name_prefix}-orchestrator"
    extract      = "${var.name_prefix}-extract"
    sfm          = "${var.name_prefix}-sfm"
    train        = "${var.name_prefix}-train"
    convert      = "${var.name_prefix}-convert"
  }

  network_connectors = {
    ingress = "arn:${local.partition}:lambda:${var.aws_region}:aws:network-connector:aws-network-connector:HTTP_INGRESS"
    egress  = "arn:${local.partition}:lambda:${var.aws_region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS"
  }

  custom_domain = var.hosted_zone_name == "" ? null : join(".", compact([var.subdomain, var.hosted_zone_name]))
  # カスタムドメインがあればそれを主にする。CloudFrontのドメインからも使えるように、両方を許可する。
  web_origins = compact([local.custom_domain == null ? "" : "https://${local.custom_domain}", "https://${aws_cloudfront_distribution.this.domain_name}"])
  web_origin  = local.web_origins[0]
}
