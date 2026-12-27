"""Fixed-scope infrastructure inventory check. Never log raw AWS responses."""
import concurrent.futures
import json
import os
from datetime import datetime, timezone

DEFAULT_REGION = "us-east-1"


def _load_config():
    region = os.environ.get("AWS_REGION_OVERRIDE") or os.environ.get("AWS_REGION") or DEFAULT_REGION
    topic = os.environ["TOPIC_ARN"]
    hosts = json.loads(os.environ["HOSTS_JSON"])
    containers = tuple(json.loads(os.environ["CONTAINERS_JSON"]))
    database = os.environ["DATABASE_NAME"]
    return region, topic, hosts, containers, database


def collect(lightsail, ssm, now, hosts, containers, database):
    checks = []
    failed_reads = []

    def host(name):
        state = lightsail.get_instance_state(instanceName=name).get("state", {}).get("name")
        return [
            (
                name,
                "OK" if state == "running" else "WARNING" if state else "UNKNOWN",
                "running" if state == "running" else "not running or state unavailable",
            )
        ]

    def container(name):
        response = lightsail.get_container_services(serviceName=name)
        items = [
            x for x in response.get("containerServices", []) if x.get("containerServiceName") == name
        ]
        if len(items) != 1:
            return [(name, "UNKNOWN", "container missing or ambiguous")]
        item = items[0]
        state = item.get("state")
        deployment = item.get("currentDeployment", {}).get("state")
        pending = item.get("nextDeployment")
        pending_bad = pending is not None and pending.get("state") != "ACTIVE"
        ok = state == "RUNNING" and deployment == "ACTIVE" and not pending_bad
        status = "OK" if ok else "UNKNOWN" if not state or not deployment else "WARNING"
        return [
            (
                name,
                status,
                "running; active deployment" if ok else "service or deployment not healthy/known",
            )
        ]

    def check_database():
        item = lightsail.get_relational_database(relationalDatabaseName=database).get(
            "relationalDatabase", {}
        )
        if item.get("name") != database or "state" not in item or "publiclyAccessible" not in item:
            return [(database, "UNKNOWN", "database identity/state/privacy unavailable")]
        ok = item["state"] == "available" and item["publiclyAccessible"] is False
        return [
            (
                database,
                "OK" if ok else "WARNING",
                "available; private" if ok else "not available or not private",
            )
        ]

    def heartbeats():
        nodes = []
        for page in ssm.get_paginator("describe_instance_information").paginate(
            Filters=[{"Key": "InstanceIds", "Values": list(hosts.values())}]
        ):
            nodes.extend(page.get("InstanceInformationList", []))
        out = []
        for name, identifier in hosts.items():
            matches = [x for x in nodes if x.get("InstanceId") == identifier]
            if len(matches) != 1 or matches[0].get("Name") != name:
                out.append((name + "/SSM", "UNKNOWN", "expected managed node missing or identity changed"))
                continue
            node = matches[0]
            timestamp = node.get("LastPingDateTime")
            if not isinstance(timestamp, datetime) or timestamp.tzinfo is None:
                out.append((name + "/SSM", "UNKNOWN", "heartbeat timestamp unavailable"))
                continue
            age = (now - timestamp).total_seconds()
            ok = node.get("PingStatus") == "Online" and 0 <= age <= 900
            out.append(
                (
                    name + "/SSM",
                    "OK" if ok else "WARNING",
                    "online; heartbeat within 15 minutes"
                    if ok
                    else "offline, stale, or invalid heartbeat",
                )
            )
        return out

    jobs = {
        **{name: (lambda n=name: host(n)) for name in hosts},
        **{name: (lambda n=name: container(n)) for name in containers},
        database: check_database,
        "SSM": heartbeats,
    }
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        futures = {pool.submit(job): name for name, job in jobs.items()}
        for future in concurrent.futures.as_completed(futures):
            name = futures[future]
            try:
                checks.extend(future.result())
            except Exception:
                # Deliberately omit error text: SDK responses/configuration may contain secrets.
                failed_reads.append(name)
                checks.append(
                    (name, "UNKNOWN", "AWS read failed; check checker permissions/service availability")
                )
    checks.sort()
    return {
        "checked_at": now.isoformat(),
        "status": "OK" if all(x[1] == "OK" for x in checks) else "ATTENTION",
        "checks": checks,
        "failed_reads": sorted(failed_reads),
    }


def run(lightsail, ssm, sns, now, *, topic, hosts, containers, database):
    report = collect(lightsail, ssm, now, hosts, containers, database)
    issues = [x for x in report["checks"] if x[1] != "OK"]
    ok_count = len(report["checks"]) - len(issues)
    total_count = len(report["checks"])

    if not issues:
        report["sns_accepted"] = False
        report["sns_skipped"] = "all_ok"
        print(json.dumps(report))
        return report

    lines = [
        "Personal servers infrastructure status: " + report["status"],
        "Checked: " + report["checked_at"],
        "Account 664759038511 / us-east-1",
        f"Summary: {ok_count}/{total_count} checks OK; {len(issues)} issue(s):",
        "",
    ]
    lines.extend(f"{name}: {status} - {detail}" for name, status, detail in issues)
    lines.extend(
        [
            "",
            "Infrastructure status only; not application, database-query, security, or backup validation.",
            "No servers, snapshots, or application settings were changed.",
        ]
    )
    try:
        response = sns.publish(
            TopicArn=topic,
            Subject="Personal servers: " + report["status"],
            Message="\n".join(lines),
        )
        if not response.get("MessageId"):
            raise RuntimeError("SNS returned no message identifier")
    except Exception:
        raise RuntimeError("Daily infrastructure report could not be accepted by SNS") from None

    report["sns_accepted"] = True
    print(json.dumps(report))
    if report["failed_reads"]:
        raise RuntimeError("Infrastructure check incomplete; sanitized summary accepted by SNS")
    return report


def handler(event, context):
    # Invocation input is intentionally ignored; no caller-controlled targets/destinations.
    import boto3
    from botocore.config import Config

    region, topic, hosts, containers, database = _load_config()
    config = Config(connect_timeout=3, read_timeout=5, retries={"mode": "standard", "total_max_attempts": 2})
    try:
        clients = [
            boto3.client(service, region_name=region, config=config)
            for service in ("lightsail", "ssm", "sns")
        ]
    except Exception:
        raise RuntimeError("Infrastructure checker AWS client initialization failed") from None
    return run(
        *clients,
        datetime.now(timezone.utc),
        topic=topic,
        hosts=hosts,
        containers=containers,
        database=database,
    )
