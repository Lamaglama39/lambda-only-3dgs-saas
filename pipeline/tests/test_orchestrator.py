import json
import time

import common
import orchestrator
import pytest
from aws_durable_execution_sdk_python.execution import InvocationStatus
from aws_durable_execution_sdk_python_testing.runner import DurableFunctionTestRunner

SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e"


@pytest.fixture
def statuses(monkeypatch):
    updates = []
    monkeypatch.setattr(
        common,
        "update_scene",
        lambda scene_id, **fields: updates.append((scene_id, fields)),
    )
    return updates


@pytest.fixture
def train_submissions(monkeypatch):
    submissions = []
    monkeypatch.setattr(
        orchestrator,
        "submit_training",
        lambda scene_id, callback_id: submissions.append(callback_id),
    )
    return submissions


def runner_with(
    extract,
    sfm=lambda e, c: {"registeredImages": 30, "startView": {"mode": "orbit"}},
    convert=None,
):
    runner = DurableFunctionTestRunner(handler=orchestrator.handler)
    runner.register_function("extract", extract)
    runner.register_function("sfm", sfm)
    runner.register_function(
        "convert",
        convert or (lambda e, c: {"sogKey": f"scenes/{e['sceneId']}/output/scene.sog"}),
    )
    return runner


def wait_for(predicate, timeout=20):
    deadline = time.time() + timeout
    while not predicate():
        if time.time() > deadline:
            raise TimeoutError
        time.sleep(0.05)


def test_pipeline_runs_all_stages_and_waits_for_training(statuses, train_submissions):
    thumbnail = f"scenes/{SCENE}/output/thumbnail.jpg"
    extract_events = []

    def extract(event, context):
        extract_events.append(event)
        return {"frameCount": 180, "thumbnailKey": thumbnail}

    with runner_with(extract=extract) as runner:
        arn = runner.run_async(
            input=json.dumps({"sceneId": SCENE, "cutout": True}), execution_timeout=60
        )
        wait_for(lambda: train_submissions)
        runner.send_callback_success(
            train_submissions[0],
            json.dumps({"plyKey": f"scenes/{SCENE}/output/scene.ply"}).encode(),
        )
        result = runner.wait_for_result(execution_arn=arn, timeout=60)

    assert result.status is InvocationStatus.SUCCEEDED
    assert json.loads(result.result) == {"sceneId": SCENE, "status": "READY"}
    assert [f["status"] for _, f in statuses] == [
        "EXTRACTING",
        "SFM",
        "TRAINING",
        "CONVERTING",
        "READY",
    ]
    assert extract_events[0] == {"sceneId": SCENE, "cutout": True}
    assert statuses[1][1]["frameCount"] == 180
    assert statuses[1][1]["thumbnailKey"] == thumbnail
    assert json.loads(statuses[2][1]["startView"]) == {"mode": "orbit"}
    assert statuses[-1][1]["sogKey"] == f"scenes/{SCENE}/output/scene.sog"
    assert "completedAt" in statuses[-1][1]


def test_pipeline_records_failure(statuses, train_submissions):
    def broken_extract(event, context):
        raise ValueError("the video could not be read")

    with runner_with(extract=broken_extract) as runner:
        result = runner.run(input=json.dumps({"sceneId": SCENE}), execution_timeout=60)

    assert result.status is InvocationStatus.SUCCEEDED
    assert json.loads(result.result)["status"] == "FAILED"
    assert statuses[-1][1]["status"] == "FAILED"
    assert statuses[-1][1]["error"]
    assert train_submissions == []
