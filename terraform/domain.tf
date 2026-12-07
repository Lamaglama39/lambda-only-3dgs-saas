### カスタムドメイン。hosted_zone_nameを指定したときだけ作る(指定しなければCloudFrontのドメイン)。

data "aws_route53_zone" "web" {
  count        = local.custom_domain == null ? 0 : 1
  name         = var.hosted_zone_name
  private_zone = false
}

resource "aws_acm_certificate" "web" {
  count    = local.custom_domain == null ? 0 : 1
  provider = aws.us_east_1

  domain_name       = local.custom_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "cert_validation" {
  for_each = { for option in flatten(aws_acm_certificate.web[*].domain_validation_options) : option.domain_name => option }

  zone_id         = data.aws_route53_zone.web[0].zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "web" {
  count    = length(aws_acm_certificate.web)
  provider = aws.us_east_1

  certificate_arn         = aws_acm_certificate.web[0].arn
  validation_record_fqdns = [for record in aws_route53_record.cert_validation : record.fqdn]
}

# CloudFrontのIPv6は無効なので、Aレコードだけを作る。
resource "aws_route53_record" "web" {
  count = local.custom_domain == null ? 0 : 1

  zone_id = data.aws_route53_zone.web[0].zone_id
  name    = local.custom_domain
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.this.domain_name
    zone_id                = aws_cloudfront_distribution.this.hosted_zone_id
    evaluate_target_health = false
  }
}
