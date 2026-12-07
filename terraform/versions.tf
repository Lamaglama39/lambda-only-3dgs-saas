terraform {
  # aws_codebuild_start_build(Terraform actions)を使うため1.14以上が必要。
  required_version = ">= 1.14.0"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # Web Functions、MicroVMs、aws_lambda_functionのaccelerator_configを使うため。6.75.0のスキーマで確認した。
      version = ">= 6.75.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4.0"
    }
    time = {
      source  = "hashicorp/time"
      version = ">= 0.12.0"
    }
    http = {
      source  = "hashicorp/http"
      version = ">= 3.4.0"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = var.tags
  }
}

# CloudFrontに付けるWAFとACMの証明書は、us-east-1に作る必要がある。
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = var.tags
  }
}
