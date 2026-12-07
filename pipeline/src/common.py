"""Helpers shared by the pipeline functions."""

import os
from datetime import UTC, datetime

import boto3

_clients: dict[str, object] = {}


def client(name: str):
    """Return a cached boto3 client so that warm invocations reuse connections."""
    if name not in _clients:
        _clients[name] = boto3.client(name)
    return _clients[name]


def now_iso() -> str:
    return datetime.now(UTC).isoformat()


def work_prefix(scene_id: str) -> str:
    """Prefix for intermediate files, which an S3 lifecycle rule deletes after 7 days."""
    return f"work/{scene_id}"


def update_scene(scene_id: str, **fields) -> None:
    """Set attributes on an existing scene and refresh updatedAt.

    The condition prevents re-creating a scene that the user deleted while the pipeline was running.
    """
    fields["updatedAt"] = now_iso()
    names = {f"#{k}": k for k in fields}
    values = {f":{k}": _attr(v) for k, v in fields.items()}
    client("dynamodb").update_item(
        TableName=os.environ["TABLE_NAME"],
        Key={"sceneId": {"S": scene_id}},
        UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
        ConditionExpression="attribute_exists(sceneId)",
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
    )


def _attr(value):
    if isinstance(value, bool):
        return {"BOOL": value}
    if isinstance(value, int | float):
        return {"N": str(value)}
    return {"S": str(value)}
