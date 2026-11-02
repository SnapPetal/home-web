#!/usr/bin/env python3
"""Move budget alerts off the retired monitoring topic, then delete that stack.

Health checks stay on the status page. nextcloud-monitoring-stack still owns
the Operations Alerts SNS topic, its export homeweb:OperationsAlertsTopicArn,
the hourly restart Lambda, and that Lambda's schedule. organization-stack no
longer imports the topic. This script runs after that deploy.

Order is fixed:
1. Point every AWS Budgets subscriber of that topic at thon.becker@gmail.com,
   except Personal Budget, which budget-stack owns.
2. Refuse to delete the stack while any of its exports are still imported.
3. Delete nextcloud-monitoring-stack.

A failure in step 1 leaves the topic in place. Email notifications from
Budgets do not use the topic and do not need an SNS confirmation.
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from typing import Any

ACCOUNT_ID = "664759038511"
REGION = "us-east-1"
STACK_NAME = "nextcloud-monitoring-stack"
ALERT_EMAIL = "thon.becker@gmail.com"
TOPIC_LOGICAL_ID = "NextcloudRecoveryTopic"
TOPIC_NAME_MARK = f"{STACK_NAME}-{TOPIC_LOGICAL_ID}"
EXPORT_NAME = "homeweb:OperationsAlertsTopicArn"
SUBSCRIBER_LIMIT = 10
STACK_MANAGED_BUDGET = "Personal Budget"


def managed_by_budget_stack(name: str) -> bool:
    """budget-stack owns this budget's limit and subscribers."""
    return name == STACK_MANAGED_BUDGET

DELETABLE_STATUSES = {
    "CREATE_COMPLETE",
    "CREATE_FAILED",
    "ROLLBACK_COMPLETE",
    "UPDATE_COMPLETE",
    "UPDATE_ROLLBACK_COMPLETE",
    "IMPORT_COMPLETE",
    "IMPORT_ROLLBACK_COMPLETE",
}


def is_monitoring_topic(address: str, exact: frozenset[str]) -> bool:
    """True for this account's Operations Alerts topic and nothing else."""
    if address in exact:
        return True
    prefix = f"arn:aws:sns:{REGION}:{ACCOUNT_ID}:{TOPIC_NAME_MARK}"
    return address.startswith(prefix)


def export_belongs_to_stack(exporting_stack_id: str, stack_name: str) -> bool:
    return f":stack/{stack_name}/" in exporting_stack_id


def switch_actions(
    subscribers: list[dict[str, Any]],
    exact: frozenset[str],
    email: str,
) -> list[tuple[str, dict[str, str]]]:
    """SNS subscribers of the monitoring topic become one direct email.

    The email is added before the SNS subscriber is removed, unless the
    notification is already at the 10 subscriber limit. Other subscribers
    stay. A second run with the email already present only removes SNS.
    """
    if not email:
        raise ValueError("alert email is empty")
    matched = [
        subscriber
        for subscriber in subscribers
        if subscriber.get("SubscriptionType") == "SNS"
        and is_monitoring_topic(str(subscriber.get("Address") or ""), exact)
    ]
    if not matched:
        return []
    has_email = any(
        subscriber.get("SubscriptionType") == "EMAIL"
        and str(subscriber.get("Address") or "").lower() == email.lower()
        for subscriber in subscribers
    )
    actions: list[tuple[str, dict[str, str]]] = []
    pending = [
        {"SubscriptionType": "SNS", "Address": str(subscriber["Address"])}
        for subscriber in matched
    ]
    if not has_email and len(subscribers) >= SUBSCRIBER_LIMIT:
        actions.append(("delete", pending.pop(0)))
    if not has_email:
        actions.append(
            ("create", {"SubscriptionType": "EMAIL", "Address": email})
        )
    actions.extend(("delete", subscriber) for subscriber in pending)
    return actions


def notification_payload(raw: dict[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "NotificationType": raw["NotificationType"],
        "ComparisonOperator": raw["ComparisonOperator"],
        "Threshold": raw["Threshold"],
    }
    for key in ("ThresholdType", "NotificationState"):
        if raw.get(key):
            payload[key] = raw[key]
    return payload


def aws(argv: list[str], payload: dict[str, Any] | None = None) -> dict[str, Any]:
    command = ["aws", "--region", REGION, "--output", "json", *argv]
    if payload is not None:
        command.extend(["--cli-input-json", json.dumps(payload)])
    last_error = ""
    for attempt in range(1, 6):
        proc = subprocess.run(
            command,
            check=False,
            text=True,
            capture_output=True,
        )
        if proc.returncode == 0:
            text = proc.stdout.strip()
            if not text:
                return {}
            parsed = json.loads(text)
            if not isinstance(parsed, dict):
                raise RuntimeError(f"{argv[0]} did not return a JSON object")
            return parsed
        last_error = (proc.stderr or proc.stdout).strip()
        if "Throttl" in last_error and attempt < 5:
            time.sleep(2 * attempt)
            continue
        raise RuntimeError(last_error or f"{' '.join(argv)} failed")
    raise RuntimeError(last_error)


def paginate(argv: list[str], key: str, payload: dict[str, Any]) -> list[Any]:
    items: list[Any] = []
    token: str | None = None
    while True:
        page_payload = dict(payload)
        if token:
            page_payload["NextToken"] = token
        page = aws(argv, page_payload)
        found = page.get(key) or []
        if not isinstance(found, list):
            raise RuntimeError(f"{key} was not a list")
        items.extend(found)
        token = page.get("NextToken")
        if not token:
            return items


def require_account() -> None:
    identity = aws(["sts", "get-caller-identity"])
    account = str(identity.get("Account") or "")
    if account != ACCOUNT_ID:
        raise RuntimeError(
            f"Refusing to edit budgets in account {account or 'unknown'}"
        )


def stack_status(name: str) -> str | None:
    proc = subprocess.run(
        [
            "aws",
            "--region",
            REGION,
            "--output",
            "json",
            "cloudformation",
            "describe-stacks",
            "--stack-name",
            name,
        ],
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        error = (proc.stderr or proc.stdout).strip()
        if "does not exist" in error:
            return None
        raise RuntimeError(error or "describe-stacks failed")
    body = json.loads(proc.stdout)
    return str(body["Stacks"][0]["StackStatus"])


def wait_stable(name: str) -> str | None:
    while True:
        status = stack_status(name)
        if status is None or status == "DELETE_COMPLETE":
            return None
        if not status.endswith("_IN_PROGRESS"):
            return status
        print(f"{name} is {status}. Waiting.")
        if status == "DELETE_IN_PROGRESS":
            waiter = "stack-delete-complete"
        elif status.startswith("UPDATE"):
            waiter = (
                "stack-rollback-complete"
                if "ROLLBACK" in status
                else "stack-update-complete"
            )
        elif status.startswith("CREATE") or status.startswith("ROLLBACK"):
            waiter = "stack-rollback-complete" if "ROLLBACK" in status else "stack-create-complete"
        else:
            raise RuntimeError(f"Refusing to wait on {name} status {status}")
        proc = subprocess.run(
            [
                "aws",
                "--region",
                REGION,
                "cloudformation",
                "wait",
                waiter,
                "--stack-name",
                name,
            ],
            check=False,
            text=True,
        )
        if proc.returncode != 0 and stack_status(name) not in (None, "DELETE_COMPLETE"):
            raise RuntimeError(f"Wait for {name} ({waiter}) failed")


def topic_arn(name: str) -> str | None:
    body = aws(
        [
            "cloudformation",
            "describe-stack-resources",
            "--stack-name",
            name,
        ]
    )
    topics = [
        str(resource["PhysicalResourceId"])
        for resource in body.get("StackResources") or []
        if resource.get("ResourceType") == "AWS::SNS::Topic"
        and resource.get("ResourceStatus") != "DELETE_COMPLETE"
        and resource.get("PhysicalResourceId")
    ]
    if not topics:
        return None
    if len(topics) != 1:
        raise RuntimeError(
            f"{name} has {len(topics)} SNS topics. Refusing to guess."
        )
    arn = topics[0]
    if not is_monitoring_topic(arn, frozenset()):
        raise RuntimeError(f"Topic {arn} is not {TOPIC_NAME_MARK}")
    return arn


def switch_budgets(exact: frozenset[str]) -> int:
    budgets = paginate(
        ["budgets", "describe-budgets"],
        "Budgets",
        {"AccountId": ACCOUNT_ID},
    )
    changed = 0
    for budget in budgets:
        budget_name = str(budget["BudgetName"])
        if managed_by_budget_stack(budget_name):
            print(
                f"{budget_name} is managed by budget-stack. "
                "Not changing its limit or subscribers."
            )
            continue
        notifications = paginate(
            ["budgets", "describe-notifications-for-budget"],
            "Notifications",
            {"AccountId": ACCOUNT_ID, "BudgetName": budget_name},
        )
        for notification in notifications:
            note = notification_payload(notification)
            subscribers = paginate(
                ["budgets", "describe-subscribers-for-notification"],
                "Subscribers",
                {
                    "AccountId": ACCOUNT_ID,
                    "BudgetName": budget_name,
                    "Notification": note,
                },
            )
            actions = switch_actions(subscribers, exact, ALERT_EMAIL)
            if not actions:
                continue
            print(f"Budget {budget_name}: {len(actions)} subscriber change(s)")
            for action, subscriber in actions:
                if action == "create":
                    aws(
                        ["budgets", "create-subscriber"],
                        {
                            "AccountId": ACCOUNT_ID,
                            "BudgetName": budget_name,
                            "Notification": note,
                            "Subscriber": subscriber,
                        },
                    )
                    print(f"  email {subscriber['Address']}")
                elif action == "delete":
                    aws(
                        ["budgets", "delete-subscriber"],
                        {
                            "AccountId": ACCOUNT_ID,
                            "BudgetName": budget_name,
                            "Notification": note,
                            "Subscriber": subscriber,
                        },
                    )
                    print(f"  removed {subscriber['SubscriptionType']} {subscriber['Address']}")
                else:
                    raise RuntimeError(f"Unknown action {action}")
            changed += 1
    return changed


def importing_stacks(export_name: str) -> list[str]:
    proc = subprocess.run(
        [
            "aws",
            "--region",
            REGION,
            "--output",
            "json",
            "cloudformation",
            "list-imports",
            "--export-name",
            export_name,
        ],
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        error = (proc.stderr or proc.stdout).strip()
        if "is not imported by any stack" in error:
            return []
        raise RuntimeError(error or f"list-imports failed for {export_name}")
    body = json.loads(proc.stdout or "{}")
    return [str(item) for item in body.get("Imports") or []]


def assert_exports_unused(name: str) -> None:
    exports = paginate(["cloudformation", "list-exports"], "Exports", {})
    owned = [
        item
        for item in exports
        if export_belongs_to_stack(str(item.get("ExportingStackId") or ""), name)
    ]
    blocked: list[str] = []
    for item in owned:
        export_name = str(item["Name"])
        importers = importing_stacks(export_name)
        for importer in importers:
            blocked.append(f"{export_name} imported by {importer}")
    if blocked:
        raise RuntimeError(
            "Refusing to delete "
            + name
            + " while exports are imported:\n"
            + "\n".join(blocked)
        )
    print(f"{name} exports are unused ({len(owned)}).")


def clear_termination_protection(name: str) -> None:
    for attempt in range(1, 6):
        proc = subprocess.run(
            [
                "aws",
                "--region",
                REGION,
                "cloudformation",
                "update-termination-protection",
                "--no-enable-termination-protection",
                "--stack-name",
                name,
            ],
            check=False,
            text=True,
            capture_output=True,
        )
        if proc.returncode == 0:
            return
        error = (proc.stderr or proc.stdout).strip()
        if "does not exist" in error:
            return
        print(f"Attempt {attempt}: could not clear termination protection.")
        print(error)
        if attempt == 5:
            raise RuntimeError(error or "update-termination-protection failed")
        time.sleep(10)


def delete_stack(name: str) -> None:
    proc = subprocess.run(
        [
            "aws",
            "--region",
            REGION,
            "cloudformation",
            "delete-stack",
            "--stack-name",
            name,
        ],
        check=False,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        error = (proc.stderr or proc.stdout).strip()
        if "does not exist" in error:
            print(f"{name} is already gone.")
            return
        raise RuntimeError(error or "delete-stack failed")
    wait = subprocess.run(
        [
            "aws",
            "--region",
            REGION,
            "cloudformation",
            "wait",
            "stack-delete-complete",
            "--stack-name",
            name,
        ],
        check=False,
        text=True,
        capture_output=True,
    )
    if wait.returncode != 0 and stack_status(name) is not None:
        error = (wait.stderr or wait.stdout).strip()
        raise RuntimeError(error or f"{name} did not delete")
    print(f"{name} deleted.")


def main() -> int:
    if STACK_NAME != "nextcloud-monitoring-stack":
        raise RuntimeError("Refusing to delete any stack other than nextcloud-monitoring-stack")
    require_account()
    status = wait_stable(STACK_NAME)
    exact: set[str] = set()
    if status is not None:
        found = topic_arn(STACK_NAME)
        if found:
            exact.add(found)
            print(f"Operations Alerts topic {found}")
        else:
            print(f"{STACK_NAME} has no SNS topic.")
    changed = switch_budgets(frozenset(exact))
    print(f"Updated {changed} budget notification(s) to {ALERT_EMAIL}.")
    if status is None:
        print(f"{STACK_NAME} is already gone.")
        return 0
    if status not in DELETABLE_STATUSES:
        raise RuntimeError(f"Refusing to delete {STACK_NAME} in status {status}")
    assert_exports_unused(STACK_NAME)
    clear_termination_protection(STACK_NAME)
    delete_stack(STACK_NAME)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        sys.stderr.write(f"{exc}\n")
        sys.exit(1)
