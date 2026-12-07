"""Lambda handler (Managed Instances, GPU): train one scene and report back to the durable orchestrator."""

import json
import logging
import os
import shutil
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path

import boto3
import trainer

logger = logging.getLogger()
logger.setLevel(logging.INFO)

HEARTBEAT_SECONDS = float(os.environ.get("HEARTBEAT_SECONDS", "60"))
_clients: dict[str, object] = {}


def client(name: str):
    if name not in _clients:
        _clients[name] = boto3.client(name)
    return _clients[name]


def handler(event, context):
    scene_id, callback_id = event["sceneId"], event["callbackId"]
    bucket = os.environ["BUCKET_NAME"]
    work = Path(os.environ.get("WORK_DIR", "/tmp")) / scene_id
    shutil.rmtree(work, ignore_errors=True)
    progress = {"step": 0}
    stop = threading.Event()
    heartbeat = threading.Thread(
        target=send_heartbeats,
        args=(scene_id, callback_id, progress, stop),
        daemon=True,
    )
    heartbeat.start()
    try:
        download_prefix(bucket, f"work/{scene_id}/sfm/", work / "sfm")
        output = work / "scene.ply"
        config = trainer.Config(
            max_steps=int(os.environ.get("MAX_STEPS", "7000")),
            time_budget_seconds=float(
                os.environ.get("TIME_BUDGET_SECONDS", str(75 * 60))
            ),
        )
        stats = trainer.train(
            work / "sfm",
            output,
            config,
            on_progress=lambda step: progress.update(step=step),
        )
        ply_key = f"scenes/{scene_id}/output/scene.ply"
        client("s3").upload_file(str(output), bucket, ply_key)
        logger.info("trained scene %s: %s", scene_id, stats)
        client("lambda").send_durable_execution_callback_success(
            CallbackId=callback_id,
            Result=json.dumps({"plyKey": ply_key, **stats}).encode(),
        )
    except Exception as error:
        logger.exception("training failed for scene %s", scene_id)
        # 失敗をcallbackで返すので、関数自体は成功で終える(非同期呼び出しの再試行で学習をやり直さない)。
        client("lambda").send_durable_execution_callback_failure(
            CallbackId=callback_id,
            Error={
                "ErrorType": type(error).__name__,
                "ErrorMessage": str(error)[:1000],
            },
        )
    finally:
        stop.set()
        heartbeat.join()
        shutil.rmtree(work, ignore_errors=True)


def send_heartbeats(
    scene_id: str, callback_id: str, progress: dict, stop: threading.Event
) -> None:
    while not stop.wait(HEARTBEAT_SECONDS):
        try:
            client("lambda").send_durable_execution_callback_heartbeat(
                CallbackId=callback_id
            )
            client("dynamodb").update_item(
                TableName=os.environ["TABLE_NAME"],
                Key={"sceneId": {"S": scene_id}},
                UpdateExpression="SET progress = :p, updatedAt = :u",
                ConditionExpression="attribute_exists(sceneId)",
                ExpressionAttributeValues={
                    ":p": {"N": str(progress["step"])},
                    ":u": {"S": datetime.now(UTC).isoformat()},
                },
            )
        except Exception:
            logger.exception("heartbeat failed")


def download_prefix(bucket: str, prefix: str, destination: Path) -> None:
    s3 = client("s3")
    keys = [
        obj["Key"]
        for page in s3.get_paginator("list_objects_v2").paginate(
            Bucket=bucket, Prefix=prefix
        )
        for obj in page.get("Contents", [])
    ]
    if not keys:
        raise FileNotFoundError(f"s3://{bucket}/{prefix} is empty")

    def fetch(key: str) -> None:
        path = destination / key[len(prefix) :]
        path.parent.mkdir(parents=True, exist_ok=True)
        s3.download_file(bucket, key, str(path))

    with ThreadPoolExecutor(max_workers=16) as pool:
        list(pool.map(fetch, keys))
