import common
import pytest


@pytest.fixture(autouse=True)
def env(monkeypatch):
    for name, value in {
        "TABLE_NAME": "scenes",
        "BUCKET_NAME": "data",
        "ORCHESTRATOR_FUNCTION": "orchestrator:live",
        "EXTRACT_FUNCTION": "extract",
        "SFM_FUNCTION": "sfm",
        "TRAIN_FUNCTION": "train",
        "CONVERT_FUNCTION": "convert",
    }.items():
        monkeypatch.setenv(name, value)


class FakeClients:
    """Stand-in for common.client() that records calls instead of reaching AWS."""

    def __init__(self, clients):
        self.clients = clients

    def __call__(self, name):
        return self.clients[name]


@pytest.fixture
def fake_clients(monkeypatch):
    def install(**clients):
        monkeypatch.setattr(common, "client", FakeClients(clients))

    return install
