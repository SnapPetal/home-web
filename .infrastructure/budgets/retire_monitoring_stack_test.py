#!/usr/bin/env python3
"""The monitoring topic is the only SNS subscriber this job rewrites."""

from __future__ import annotations

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from retire_monitoring_stack import (  # noqa: E402
    ACCOUNT_ID,
    ALERT_EMAIL,
    REGION,
    STACK_NAME,
    export_belongs_to_stack,
    is_monitoring_topic,
    managed_by_budget_stack,
    switch_actions,
)

TOPIC = (
    f"arn:aws:sns:{REGION}:{ACCOUNT_ID}:"
    f"{STACK_NAME}-NextcloudRecoveryTopicABC123"
)
OTHER = f"arn:aws:sns:{REGION}:{ACCOUNT_ID}:some-other-topic"


class TopicMatchTest(unittest.TestCase):
    def test_exact_arn_matches(self) -> None:
        self.assertTrue(is_monitoring_topic(TOPIC, frozenset({TOPIC})))

    def test_generated_name_matches_without_exact_set(self) -> None:
        self.assertTrue(is_monitoring_topic(TOPIC, frozenset()))

    def test_other_topic_does_not_match(self) -> None:
        self.assertFalse(is_monitoring_topic(OTHER, frozenset()))

    def test_other_account_does_not_match(self) -> None:
        foreign = TOPIC.replace(ACCOUNT_ID, "111111111111")
        self.assertFalse(is_monitoring_topic(foreign, frozenset()))

    def test_export_stack_id_must_be_the_path_segment(self) -> None:
        arn = (
            f"arn:aws:cloudformation:{REGION}:{ACCOUNT_ID}:"
            f"stack/{STACK_NAME}/guid"
        )
        self.assertTrue(export_belongs_to_stack(arn, STACK_NAME))
        self.assertFalse(
            export_belongs_to_stack(
                arn.replace(f"/{STACK_NAME}/", f"/{STACK_NAME}-old/"),
                STACK_NAME,
            )
        )


class SwitchTest(unittest.TestCase):
    def test_sns_subscriber_becomes_email(self) -> None:
        actions = switch_actions(
            [{"SubscriptionType": "SNS", "Address": TOPIC}],
            frozenset({TOPIC}),
            ALERT_EMAIL,
        )
        self.assertEqual(
            actions,
            [
                ("create", {"SubscriptionType": "EMAIL", "Address": ALERT_EMAIL}),
                ("delete", {"SubscriptionType": "SNS", "Address": TOPIC}),
            ],
        )

    def test_existing_email_is_kept_and_sns_is_removed(self) -> None:
        actions = switch_actions(
            [
                {"SubscriptionType": "EMAIL", "Address": ALERT_EMAIL},
                {"SubscriptionType": "SNS", "Address": TOPIC},
            ],
            frozenset({TOPIC}),
            ALERT_EMAIL,
        )
        self.assertEqual(
            actions,
            [("delete", {"SubscriptionType": "SNS", "Address": TOPIC})],
        )

    def test_other_subscribers_stay(self) -> None:
        self.assertEqual(
            switch_actions(
                [
                    {"SubscriptionType": "SNS", "Address": OTHER},
                    {"SubscriptionType": "EMAIL", "Address": "other@example.com"},
                ],
                frozenset({TOPIC}),
                ALERT_EMAIL,
            ),
            [],
        )

    def test_full_notification_frees_a_slot_before_adding_email(self) -> None:
        subscribers = [
            {"SubscriptionType": "EMAIL", "Address": f"user{i}@example.com"}
            for i in range(9)
        ]
        subscribers.append({"SubscriptionType": "SNS", "Address": TOPIC})
        actions = switch_actions(subscribers, frozenset({TOPIC}), ALERT_EMAIL)
        self.assertEqual(actions[0][0], "delete")
        self.assertEqual(actions[1][0], "create")
        self.assertNotIn(
            ("delete", {"SubscriptionType": "EMAIL", "Address": "user0@example.com"}),
            actions,
        )


class StackOwnedBudgetTest(unittest.TestCase):
    def test_personal_budget_is_left_to_budget_stack(self) -> None:
        self.assertTrue(managed_by_budget_stack("Personal Budget"))
        self.assertFalse(managed_by_budget_stack("Other Budget"))


if __name__ == "__main__":
    unittest.main()
