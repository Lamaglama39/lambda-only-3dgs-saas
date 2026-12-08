resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${var.name_prefix}-web"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# Web Functionsのオリジンは「常に署名し、利用者のAuthorizationヘッダーは残す」だけに対応している。
resource "aws_cloudfront_origin_access_control" "api" {
  name                              = "${var.name_prefix}-api"
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always-amz-auth"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

# GETとHEADでもAuthorizationヘッダーをオリジンへ渡すには、キャッシュキーに含める必要がある。
# APIはキャッシュさせたくないので、既定のTTLを0にし、APIの応答にもCache-Controlを付けない。
resource "aws_cloudfront_cache_policy" "api" {
  name        = "${var.name_prefix}-api"
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 1

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = false
    enable_accept_encoding_brotli = false

    headers_config {
      header_behavior = "whitelist"
      headers {
        items = ["Authorization"]
      }
    }

    cookies_config {
      cookie_behavior = "none"
    }

    query_strings_config {
      query_string_behavior = "all"
    }
  }
}

resource "aws_cloudfront_distribution" "this" {
  enabled             = true
  default_root_object = "index.html"
  price_class         = "PriceClass_200"
  comment             = "${var.name_prefix} web and API"
  aliases             = local.custom_domain == null ? [] : [local.custom_domain]
  web_acl_id          = aws_wafv2_web_acl.this.arn
  # WAFのIP制御はIPv4のアドレスで判定するため、IPv6は有効にしない。
  is_ipv6_enabled = false

  origin {
    origin_id                = "web"
    domain_name              = aws_s3_bucket.this["web"].bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  origin {
    origin_id                = "api"
    domain_name              = aws_lambdaweb_function_endpoint.api.domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.api.id

    custom_origin_config {
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
      http_port              = 80
      https_port             = 443
    }
  }

  default_cache_behavior {
    target_origin_id       = "web"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
    compress               = true
  }

  ordered_cache_behavior {
    path_pattern           = "/api/*"
    target_origin_id       = "api"
    viewer_protocol_policy = "https-only"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = aws_cloudfront_cache_policy.api.id
    # Web Functionsのエンドポイントは、Hostヘッダーが自分のドメイン名でないと404を返す。
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
  }

  # 4xxの応答は既定で10秒キャッシュされ、共有された直後にシーンを開くと、共有の前の404が返った。
  # キャッシュキーにはAuthorizationヘッダーが入るので、ほかのユーザーには返らない。
  custom_error_response {
    error_code            = 404
    error_caching_min_ttl = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = local.custom_domain == null
    acm_certificate_arn            = local.custom_domain == null ? null : aws_acm_certificate_validation.web[0].certificate_arn
    ssl_support_method             = local.custom_domain == null ? null : "sni-only"
    minimum_protocol_version       = local.custom_domain == null ? "TLSv1" : "TLSv1.2_2021"
  }
}
