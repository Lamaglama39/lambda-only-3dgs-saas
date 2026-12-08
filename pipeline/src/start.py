"""Start the pipeline when a video upload completes (S3 event)."""

import json
import logging
import os
import re
from urllib.parse import unquote_plus

import common

logger = logging.getLogger()
logger.setLevel(logging.INFO)

UPLOAD_KEY = re.compile(
    r"uploads/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/video"
)


def handler(event, context):
    for record in event.get("Records", []):
        key = unquote_plus(record["s3"]["object"]["key"])
        match = UPLOAD_KEY.fullmatch(key)
        if not match:
            logger.warning("ignored object %s", key)
            continue
        start_scene(match.group(1))


def start_scene(scene_id: str) -> None:
    # QUEUEDも許すのは、invokeの失敗でこの関数がリトライされたときに起動し直せるようにするため。
    # 二重起動はDurableExecutionNameで防ぐ。
    try:
        scene = common.client("dynamodb").update_item(
            TableName=os.environ["TABLE_NAME"],
            Key={"sceneId": {"S": scene_id}},
            UpdateExpression="SET #status = :queued, uploadedAt = :now, updatedAt = :now",
            ConditionExpression="#status IN (:uploading, :queued)",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={
                ":queued": {"S": "QUEUED"},
                ":uploading": {"S": "UPLOADING"},
                ":now": {"S": common.now_iso()},
            },
            ReturnValues="ALL_NEW",
        )["Attributes"]
    except common.client("dynamodb").exceptions.ConditionalCheckFailedException:
        logger.info("scene %s is not waiting for an upload", scene_id)
        return

    common.client("lambda").invoke(
        FunctionName=os.environ["ORCHESTRATOR_FUNCTION"],
        InvocationType="Event",
        DurableExecutionName=scene_id,
        Payload=json.dumps(
            {"sceneId": scene_id, "cutout": scene.get("cutout", {}).get("BOOL", False)}
        ).encode(),
    )
    logger.info("started pipeline for scene %s", scene_id)
