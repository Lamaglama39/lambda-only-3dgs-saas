output "url" {
  description = "画面のURL"
  value       = local.web_origin
}

output "user_pool_id" {
  description = "CognitoのユーザープールID"
  value       = aws_cognito_user_pool.this.id
}

output "gpu_availability_zones" {
  description = "学習関数(Managed Instances)を置くAZ"
  value       = local.azs
}

output "train_function_deployed" {
  description = "GPUの学習関数を作ったかどうか。falseのあいだは、パイプラインは学習の段階で失敗する。"
  value       = var.deploy_gpu_function
}
