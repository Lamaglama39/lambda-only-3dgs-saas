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
