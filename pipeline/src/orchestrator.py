"""Durable function that runs extract -> sfm -> train -> convert for one scene."""

import json
import os

import common
from aws_durable_execution_sdk_python import DurableContext, durable_execution
from aws_durable_execution_sdk_python.config import Duration, WaitForCallbackConfig

# GPUは1台なので、同時に来た学習は非同期呼び出しのキューで順番を待つ。キューで待てるのは最大6時間
# (maximum_event_age)、学習は最大90分なので、その合計より長く待つ。
TRAIN_CALLBACK_TIMEOUT = Duration.from_hours(8)
# キューで待つ間はハートビートが来ないため、5分にしていたときは順番待ちのシーンが失敗した。
# shortcut: 学習が強制終了する(メモリ不足など)と、FAILEDになるまで最大7時間かかる。
# 早く気づくには、学習の非同期呼び出しの失敗の送り先(on-failure destination)からcallbackに失敗を返す。
TRAIN_HEARTBEAT_TIMEOUT = Duration.from_hours(7)


@durable_execution
def handler(event, context: DurableContext):
    scene_id = event["sceneId"]
    payload = {"sceneId": scene_id}
    try:
        set_status(context, scene_id, "EXTRACTING")
        # 物体だけを切り抜くか(アップロード時に選ぶ)。切り抜くのはextractだけで、後の段階は同じ処理になる。
        extracted = context.invoke(
            os.environ["EXTRACT_FUNCTION"],
            {**payload, "cutout": event.get("cutout", False)},
            name="extract",
        )

        set_status(
            context,
            scene_id,
            "SFM",
            frameCount=extracted["frameCount"],
            thumbnailKey=extracted["thumbnailKey"],
        )
        reconstructed = context.invoke(os.environ["SFM_FUNCTION"], payload, name="sfm")

        # ビューアの最初の視点(撮り方で変わる)。DynamoDBには文字列で置き、APIが展開して返す。
        set_status(
            context,
            scene_id,
            "TRAINING",
            progress=0,
            startView=json.dumps(reconstructed["startView"]),
        )
        # Managed Instancesで30分を超えて動かせるのは非同期呼び出しだけなので、invokeではなくcallbackで待つ。
        trained = context.wait_for_callback(
            lambda callback_id, _: submit_training(scene_id, callback_id),
            name="train",
            config=WaitForCallbackConfig(
                timeout=TRAIN_CALLBACK_TIMEOUT,
                heartbeat_timeout=TRAIN_HEARTBEAT_TIMEOUT,
            ),
        )
        trained = json.loads(trained) if isinstance(trained, str | bytes) else trained

        set_status(context, scene_id, "CONVERTING", plyKey=trained["plyKey"])
        converted = context.invoke(
            os.environ["CONVERT_FUNCTION"], payload, name="convert"
        )

        set_status(
            context,
            scene_id,
            "READY",
            sogKey=converted["sogKey"],
            completedAt=common.now_iso(),
        )
        return {"sceneId": scene_id, "status": "READY"}
    except Exception as error:  # noqa: BLE001
        message = str(error)[:1000] or type(error).__name__
        context.step(
            lambda _: common.update_scene(scene_id, status="FAILED", error=message),
            name="mark-failed",
        )
        return {"sceneId": scene_id, "status": "FAILED", "error": message}


def set_status(context: DurableContext, scene_id: str, status: str, **fields) -> None:
    context.step(
        lambda _: common.update_scene(scene_id, status=status, **fields),
        name=f"status-{status}",
    )


def submit_training(scene_id: str, callback_id: str) -> None:
    common.client("lambda").invoke(
        FunctionName=os.environ["TRAIN_FUNCTION"],
        Qualifier=os.environ.get("TRAIN_FUNCTION_QUALIFIER", "$LATEST.PUBLISHED"),
        InvocationType="Event",
        Payload=json.dumps({"sceneId": scene_id, "callbackId": callback_id}).encode(),
    )
