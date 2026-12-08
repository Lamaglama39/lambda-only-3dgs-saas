variable "aws_region" {
  description = "デプロイ先のリージョン。g6.xlarge、Web Functions、MicroVMs、durable functionsがすべて使える必要がある。"
  type        = string
  default     = "ap-northeast-1"
}

variable "name_prefix" {
  description = "作成するリソース名に付けるプレフィックス"
  type        = string
  default     = "l3dgs"
}

variable "vpc_cidr" {
  description = "GPU関数を置くVPCのCIDR。/24単位でパブリック1つとプライベートをGPU提供AZの数だけ切り出す。"
  type        = string
  default     = "10.40.0.0/16"
}

variable "gpu_instance_type" {
  description = "学習に使うGPUインスタンスタイプ"
  type        = string
  default     = "g6.xlarge"
}

variable "max_vcpu_count" {
  description = "キャパシティプロバイダー全体のvCPU上限。12未満はLambdaに拒否される。"
  type        = number
  default     = 12

  validation {
    condition     = var.max_vcpu_count >= 12
    error_message = "max_vcpu_count must be 12 or greater (Lambda rejects smaller values as below the recommended minimum)."
  }
}

variable "deploy_gpu_function" {
  description = "GPUの学習関数を作るかどうか。GPUのクォータ(Running On-Demand G and VT instances)の承認後にtrueにする。"
  type        = bool
  default     = false
}

variable "train_max_steps" {
  # 7000だと細部が粗かったため、3DGSの論文と同じ30000にする。時間を優先するときは7000に下げる。
  description = "学習のステップ数。最大30000。"
  type        = number
  default     = 30000

  validation {
    condition     = var.train_max_steps >= 1000 && var.train_max_steps <= 30000
    error_message = "train_max_steps must be between 1000 and 30000."
  }
}

variable "python_base_image" {
  description = "Pythonの関数(extract、sfm、train)のベースイメージ。ダイジェストで固定する。"
  type        = string
  default     = "public.ecr.aws/lambda/python:3.13@sha256:f997db32f844709767d5dae2c1767a93797fc88e2f15c4075e3e50866368213d"

  # buildspecがこの値で--build-argを上書きするため、タグだけの指定で固定が外れないようにする。
  validation {
    condition     = can(regex("^public\\.ecr\\.aws/lambda/python:[^@]+@sha256:[0-9a-f]{64}$", var.python_base_image))
    error_message = "python_base_image must be pinned by digest (public.ecr.aws/lambda/python:<tag>@sha256:<digest>)."
  }
}

variable "node_base_image" {
  description = "convert関数のベースイメージ。ダイジェストで固定する。"
  type        = string
  default     = "public.ecr.aws/lambda/nodejs:24@sha256:7db1a30cdb232e09e3941728094d7df38689be237030544f8675a1401b83cbd1"

  validation {
    condition     = can(regex("^public\\.ecr\\.aws/lambda/nodejs:[^@]+@sha256:[0-9a-f]{64}$", var.node_base_image))
    error_message = "node_base_image must be pinned by digest (public.ecr.aws/lambda/nodejs:<tag>@sha256:<digest>)."
  }
}

variable "microvm_base_image_name" {
  description = "MicroVMのLambda管理のベースイメージ(OSとサービスの部品)。コンテナのベースイメージはapps/session/Dockerfileで指定する。"
  type        = string
  default     = "al2023-1"
}

variable "microvm_base_image_version" {
  description = "MicroVMのベースイメージのバージョン。CloudFormationでは必須。aws lambda-microvms list-managed-microvm-image-versionsで確認する。"
  type        = string
  default     = "4"
}

variable "local_dev_origin" {
  description = "ローカルの開発サーバー(vite)のオリジン。Cognitoのコールバックと、S3のCORSで許可する。空にすると許可しない。"
  type        = string
  default     = "http://localhost:5173"
}

variable "allow_my_ip" {
  description = "Terraformを実行した端末のグローバルIP(checkip.amazonaws.comで取得)を、画面とAPIの許可リストに加える。IPが変わったらapplyし直す。"
  type        = bool
  default     = true
}

variable "allowed_cidrs" {
  description = "画面とAPIを許可するIPv4のCIDR。allow_my_ipと合わせて許可リストが空でなければ、それ以外からのアクセスをWAFで止める。"
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for cidr in var.allowed_cidrs : can(cidrhost(cidr, 0)) && !strcontains(cidr, ":")])
    error_message = "allowed_cidrsにはIPv4のCIDR(例：203.0.113.10/32)を指定してください。"
  }
}

variable "hosted_zone_name" {
  description = "カスタムドメインに使う作成済みのパブリックホストゾーン(例：example.com)。空ならCloudFrontのドメインを使う。"
  type        = string
  default     = ""
}

variable "subdomain" {
  description = "カスタムドメインのサブドメイン(例：splat)。hosted_zone_nameを指定したときだけ使う。空ならホストゾーンの名前そのものを使う。"
  type        = string
  default     = ""
}

variable "tags" {
  description = "全リソースに付ける共通タグ"
  type        = map(string)
  default = {
    Project   = "lambda-only-3dgs-saas"
    ManagedBy = "terraform"
  }
}
