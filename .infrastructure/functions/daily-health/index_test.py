import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import index  # noqa: E402


HOSTS = {
    "vaultwarden": "mi-111",
    "homeassistant": "mi-222",
    "personal-web": "mi-333",
    "n8n": "mi-444",
}
CONTAINERS = ("ente", "searxng")
DATABASE = "personal-database"
TOPIC = "arn:aws:sns:us-east-1:664759038511:personal-server-alerts"


class FakePaginator:
    def __init__(self, nodes):
        self._nodes = nodes

    def paginate(self, **kwargs):
        return [{"InstanceInformationList": self._nodes}]


class FakeLightsail:
    def __init__(self, host_states=None, container_states=None, db_state="available", db_public=False, fail_hosts=None):
        self.host_states = host_states or {name: "running" for name in HOSTS}
        self.container_states = container_states or {
            name: {"containerServiceName": name, "state": "RUNNING", "currentDeployment": {"state": "ACTIVE"}}
            for name in CONTAINERS
        }
        self.db_state = db_state
        self.db_public = db_public
        self.fail_hosts = set(fail_hosts or ())

    def get_instance_state(self, instanceName):
        if instanceName in self.fail_hosts:
            raise RuntimeError("secret-token-should-never-leak")
        return {"state": {"name": self.host_states.get(instanceName)}}

    def get_container_services(self, serviceName):
        item = self.container_states.get(serviceName)
        return {"containerServices": [item] if item else []}

    def get_relational_database(self, relationalDatabaseName):
        return {
            "relationalDatabase": {
                "name": relationalDatabaseName,
                "state": self.db_state,
                "publiclyAccessible": self.db_public,
            }
        }


class FakeSsm:
    def __init__(self, nodes):
        self._nodes = nodes

    def get_paginator(self, name):
        assert name == "describe_instance_information"
        return FakePaginator(self._nodes)


class FakeSns:
    def __init__(self):
        self.published = []

    def publish(self, **kwargs):
        self.published.append(kwargs)
        return {"MessageId": "msg-123"}


def healthy_nodes(now):
    return [
        {
            "InstanceId": identifier,
            "Name": name,
            "PingStatus": "Online",
            "LastPingDateTime": now - timedelta(minutes=2),
        }
        for name, identifier in HOSTS.items()
    ]


class DailyHealthTests(unittest.TestCase):
    def test_all_ok_skips_sns(self):
        now = datetime(2026, 12, 27, 15, 0, tzinfo=timezone.utc)
        sns = FakeSns()
        report = index.run(
            FakeLightsail(),
            FakeSsm(healthy_nodes(now)),
            sns,
            now,
            topic=TOPIC,
            hosts=HOSTS,
            containers=CONTAINERS,
            database=DATABASE,
        )
        self.assertEqual(report["status"], "OK")
        self.assertEqual(report["sns_accepted"], False)
        self.assertEqual(report["sns_skipped"], "all_ok")
        self.assertEqual(len(report["checks"]), 11)
        self.assertEqual(sns.published, [])

    def test_issue_publishes_only_non_ok_checks(self):
        now = datetime(2026, 12, 27, 15, 0, tzinfo=timezone.utc)
        host_states = {name: "running" for name in HOSTS}
        host_states["n8n"] = "stopped"
        sns = FakeSns()
        report = index.run(
            FakeLightsail(host_states=host_states),
            FakeSsm(healthy_nodes(now)),
            sns,
            now,
            topic=TOPIC,
            hosts=HOSTS,
            containers=CONTAINERS,
            database=DATABASE,
        )
        self.assertEqual(report["status"], "ATTENTION")
        self.assertEqual(report["sns_accepted"], True)
        self.assertEqual(len(sns.published), 1)
        message = sns.published[0]["Message"]
        self.assertIn("Summary: 10/11 checks OK; 1 issue(s):", message)
        self.assertIn("n8n: WARNING - not running or state unavailable", message)
        self.assertNotIn("vaultwarden: OK", message)
        self.assertNotIn("personal-database: OK", message)

    def test_failed_read_sanitizes_error_and_raises(self):
        now = datetime(2026, 12, 27, 15, 0, tzinfo=timezone.utc)
        sns = FakeSns()
        with self.assertRaises(RuntimeError):
            index.run(
                FakeLightsail(fail_hosts={"vaultwarden"}),
                FakeSsm(healthy_nodes(now)),
                sns,
                now,
                topic=TOPIC,
                hosts=HOSTS,
                containers=CONTAINERS,
                database=DATABASE,
            )
        self.assertEqual(len(sns.published), 1)
        message = sns.published[0]["Message"]
        self.assertIn("vaultwarden: UNKNOWN - AWS read failed", message)
        self.assertNotIn("secret-token-should-never-leak", message)


if __name__ == "__main__":
    unittest.main()
