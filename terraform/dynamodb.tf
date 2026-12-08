resource "aws_dynamodb_table" "scenes" {
  name         = "${var.name_prefix}-scenes"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sceneId"

  attribute {
    name = "sceneId"
    type = "S"
  }

  attribute {
    name = "ownerId"
    type = "S"
  }

  attribute {
    name = "createdAt"
    type = "S"
  }

  global_secondary_index {
    name            = "byOwner"
    projection_type = "ALL"

    key_schema {
      attribute_name = "ownerId"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "createdAt"
      key_type       = "RANGE"
    }
  }
}

# シーンの共有。シーンのテーブルはキーがsceneIdだけで、1つのシーンに複数の共有を持てないため、別のテーブルにする。
resource "aws_dynamodb_table" "shares" {
  name         = "${var.name_prefix}-shares"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sceneId"
  range_key    = "userId"

  attribute {
    name = "sceneId"
    type = "S"
  }

  attribute {
    name = "userId"
    type = "S"
  }

  # 自分に共有されたシーンを引く。
  global_secondary_index {
    name            = "byUser"
    projection_type = "ALL"

    key_schema {
      attribute_name = "userId"
      key_type       = "HASH"
    }
  }
}
