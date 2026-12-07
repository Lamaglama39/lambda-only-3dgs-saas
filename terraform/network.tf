# VPCに置くのはGPUの学習関数(Managed Instances)だけ。ほかの関数、Web Functions、MicroVMsはVPCの外で動かす。

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = "${var.name_prefix}-vpc"
  }
}

# VPCの既定SG(同じSG内の全通信と全アウトバウンドを許可)は使わないので、ルールを空にしておく。
resource "aws_default_security_group" "this" {
  vpc_id = aws_vpc.this.id

  tags = {
    Name = "${var.name_prefix}-default-sg-unused"
  }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id

  tags = {
    Name = "${var.name_prefix}-igw"
  }
}

# shortcut: NATゲートウェイ(1日約$1.6)を置かず、GPUのインスタンスをパブリックサブネットに置いてパブリックIPを付ける
# (Lambda Managed Instancesのネットワークの選択肢の1つ。外向きの通信はLambdaのAPIへのcallbackなど1時間に1MB未満)。
# インバウンドはセキュリティグループで全て拒否する。本番でインスタンスにパブリックIPを付けたくないときは、NATゲートウェイか
# VPCエンドポイント(Lambda、ECR、CloudWatch Logs)に戻す。
resource "aws_subnet" "gpu" {
  count = length(local.azs)

  vpc_id                  = aws_vpc.this.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index + 1)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = true

  tags = {
    Name = "${var.name_prefix}-gpu-${local.azs[count.index]}"
  }
}

# 容量プロバイダーが使っているサブネットをそのまま使い、作り直さない。
moved {
  from = aws_subnet.private
  to   = aws_subnet.gpu
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }

  tags = {
    Name = "${var.name_prefix}-public-rt"
  }
}

resource "aws_route_table_association" "gpu" {
  count = length(aws_subnet.gpu)

  subnet_id      = aws_subnet.gpu[count.index].id
  route_table_id = aws_route_table.public.id
}

moved {
  from = aws_route_table_association.private
  to   = aws_route_table_association.gpu
}

# 学習データの取得、ECRのイメージレイヤー(S3から配信)、進捗の書き込みを、AWSのネットワークの中で行う。
resource "aws_vpc_endpoint" "gateway" {
  for_each = toset(["s3", "dynamodb"])

  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.public.id]

  tags = {
    Name = "${var.name_prefix}-${each.key}-endpoint"
  }
}

# インバウンドは一切許可しない(関数の呼び出しはVPCを経由しない)。
# アウトバウンドもAWS APIとイメージ取得に必要なHTTPSのみ。DNSとNTPはセキュリティグループの評価対象外。
resource "aws_security_group" "gpu" {
  name        = "${var.name_prefix}-gpu-sg"
  description = "Lambda Managed Instances for training (egress HTTPS only)"
  vpc_id      = aws_vpc.this.id

  tags = {
    Name = "${var.name_prefix}-gpu-sg"
  }
}

resource "aws_vpc_security_group_egress_rule" "gpu_https" {
  security_group_id = aws_security_group.gpu.id
  description       = "HTTPS to AWS APIs and ECR"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}
