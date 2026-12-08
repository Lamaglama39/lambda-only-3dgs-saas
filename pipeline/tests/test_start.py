import json
from types import SimpleNamespace

import start

SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e"


class ConditionalCheckFailed(Exception):
    pass


class FakeDynamo:
    exceptions = SimpleNamespace(ConditionalCheckFailedException=ConditionalCheckFailed)

    def __init__(self, fail=False, attributes=None):
        self.fail = fail
        self.attributes = attributes or {}
        self.calls = []

    def update_item(self, **kwargs):
        self.calls.append(kwargs)
        if self.fail:
            raise ConditionalCheckFailed()
        return {"Attributes": self.attributes}


class FakeLambda:
    def __init__(self):
        self.calls = []

    def invoke(self, **kwargs):
        self.calls.append(kwargs)


def s3_event(key):
    return {"Records": [{"s3": {"object": {"key": key}}}]}


def test_start_queues_scene_and_invokes_orchestrator(fake_clients):
    dynamo, lam = FakeDynamo(), FakeLambda()
    fake_clients(dynamodb=dynamo, **{"lambda": lam})

    start.handler(s3_event(f"uploads/{SCENE}/video"), None)

    assert dynamo.calls[0]["Key"] == {"sceneId": {"S": SCENE}}
    assert dynamo.calls[0]["ExpressionAttributeValues"][":queued"] == {"S": "QUEUED"}
    assert "uploadedAt = :now" in dynamo.calls[0]["UpdateExpression"]
    call = lam.calls[0]
    assert call["FunctionName"] == "orchestrator:live"
    assert call["InvocationType"] == "Event"
    assert call["DurableExecutionName"] == SCENE
    assert json.loads(call["Payload"]) == {"sceneId": SCENE, "cutout": False}


def test_start_passes_the_cutout_choice(fake_clients):
    lam = FakeLambda()
    dynamo = FakeDynamo(attributes={"cutout": {"BOOL": True}})
    fake_clients(dynamodb=dynamo, **{"lambda": lam})
    start.handler(s3_event(f"uploads/{SCENE}/video"), None)
    assert json.loads(lam.calls[0]["Payload"])["cutout"] is True


def test_start_skips_scene_that_is_not_uploading(fake_clients):
    lam = FakeLambda()
    fake_clients(dynamodb=FakeDynamo(fail=True), **{"lambda": lam})
    start.handler(s3_event(f"uploads/{SCENE}/video"), None)
    assert lam.calls == []


def test_start_ignores_other_keys(fake_clients):
    dynamo, lam = FakeDynamo(), FakeLambda()
    fake_clients(dynamodb=dynamo, **{"lambda": lam})
    for key in [
        "uploads/not-a-uuid/video",
        f"uploads/{SCENE}/other",
        f"scenes/{SCENE}/video",
    ]:
        start.handler(s3_event(key), None)
    assert dynamo.calls == [] and lam.calls == []
