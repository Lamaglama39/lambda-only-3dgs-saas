import json
import time

import handler
import pytest
import trainer

SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e"


class FakeS3:
    def __init__(self, keys):
        self.keys = keys
        self.uploads = []

    def get_paginator(self, name):
        keys = self.keys

        class Paginator:
            def paginate(self, Bucket, Prefix):
                return [
                    {"Contents": [{"Key": k} for k in keys if k.startswith(Prefix)]}
                ]

        return Paginator()

    def download_file(self, bucket, key, path):
        with open(path, "w") as f:
            f.write(key)

    def upload_file(self, path, bucket, key):
        self.uploads.append(key)


class FakeLambda:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        return lambda **kwargs: self.calls.append((name, kwargs))


class FakeDynamo:
    def __init__(self):
        self.updates = []

    def update_item(self, **kwargs):
        self.updates.append(kwargs)


@pytest.fixture
def clients(monkeypatch, tmp_path):
    monkeypatch.setenv("WORK_DIR", str(tmp_path))
    monkeypatch.setenv("BUCKET_NAME", "data")
    monkeypatch.setenv("TABLE_NAME", "scenes")
    fakes = {
        "s3": FakeS3(
            [
                f"work/{SCENE}/sfm/cameras.json",
                f"work/{SCENE}/sfm/images/frame_00000.jpg",
            ]
        ),
        "lambda": FakeLambda(),
        "dynamodb": FakeDynamo(),
    }
    monkeypatch.setattr(handler, "client", fakes.__getitem__)
    return fakes


def test_handler_uploads_ply_and_reports_success(clients, monkeypatch):
    def fake_train(scene_dir, output, config, on_progress):
        assert (scene_dir / "images" / "frame_00000.jpg").exists()
        on_progress(100)
        output.write_bytes(b"ply")
        return {"steps": 7000, "numGaussians": 10}

    monkeypatch.setattr(trainer, "train", fake_train)
    handler.handler({"sceneId": SCENE, "callbackId": "cb-1"}, None)

    assert clients["s3"].uploads == [f"scenes/{SCENE}/output/scene.ply"]
    name, kwargs = clients["lambda"].calls[-1]
    assert name == "send_durable_execution_callback_success"
    assert kwargs["CallbackId"] == "cb-1"
    assert json.loads(kwargs["Result"]) == {
        "plyKey": f"scenes/{SCENE}/output/scene.ply",
        "steps": 7000,
        "numGaussians": 10,
    }


def test_handler_reports_failure_instead_of_raising(clients, monkeypatch):
    def broken_train(*args, **kwargs):
        raise RuntimeError("loss diverged at step 10")

    monkeypatch.setattr(trainer, "train", broken_train)
    handler.handler({"sceneId": SCENE, "callbackId": "cb-1"}, None)

    name, kwargs = clients["lambda"].calls[-1]
    assert name == "send_durable_execution_callback_failure"
    assert kwargs["Error"] == {
        "ErrorType": "RuntimeError",
        "ErrorMessage": "loss diverged at step 10",
    }


def test_heartbeats_are_sent_while_training(clients, monkeypatch):
    monkeypatch.setattr(handler, "HEARTBEAT_SECONDS", 0.05)

    def slow_train(scene_dir, output, config, on_progress):
        on_progress(300)
        time.sleep(0.3)
        output.write_bytes(b"ply")
        return {}

    monkeypatch.setattr(trainer, "train", slow_train)
    handler.handler({"sceneId": SCENE, "callbackId": "cb-1"}, None)

    heartbeats = [
        c
        for c in clients["lambda"].calls
        if c[0] == "send_durable_execution_callback_heartbeat"
    ]
    assert heartbeats and heartbeats[0][1] == {"CallbackId": "cb-1"}
    assert clients["dynamodb"].updates[0]["ExpressionAttributeValues"][":p"] == {
        "N": "300"
    }
