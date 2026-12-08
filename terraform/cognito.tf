resource "aws_cognito_user_pool" "this" {
  name = "${var.name_prefix}-users"

  # セルフサインアップは無効にし、管理者がユーザーを作る。
  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  password_policy {
    minimum_length    = 12
    require_lowercase = true
    require_numbers   = true
    require_symbols   = false
    require_uppercase = true
  }
}

resource "aws_cognito_user_pool_client" "web" {
  name         = "${var.name_prefix}-web"
  user_pool_id = aws_cognito_user_pool.this.id

  # ブラウザで動く公開クライアントなので、シークレットは持たずにPKCEを使う。
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = [for origin in compact(concat(local.web_origins, [var.local_dev_origin])) : "${origin}/"]
  logout_urls                          = [for origin in compact(concat(local.web_origins, [var.local_dev_origin])) : "${origin}/"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"]
  prevent_user_existence_errors        = "ENABLED"
}

resource "aws_cognito_user_pool_domain" "this" {
  # ドメインのプレフィックスはリージョン内で一意にする必要がある。
  domain                = "${var.name_prefix}-${local.account_id}"
  user_pool_id          = aws_cognito_user_pool.this.id
  managed_login_version = 2
}

# マネージドログイン(バージョン2)は、クライアントごとにブランディングを作らないとログイン画面が表示されない。
# 配色は画面(apps/web/src/style.css)に合わせる。settingsはCognitoの既定値を取得して、色、ロゴ、ファビコンだけを変えたもの。
resource "aws_cognito_managed_login_branding" "web" {
  user_pool_id = aws_cognito_user_pool.this.id
  client_id    = aws_cognito_user_pool_client.web.id
  settings     = file("${path.module}/branding/login.json")

  asset {
    bytes      = filebase64("${path.module}/branding/logo.svg")
    category   = "FORM_LOGO"
    color_mode = "LIGHT"
    extension  = "SVG"
  }

  asset {
    bytes      = filebase64("${path.module}/../apps/web/public/favicon.svg")
    category   = "FAVICON_SVG"
    color_mode = "LIGHT"
    extension  = "SVG"
  }
}
