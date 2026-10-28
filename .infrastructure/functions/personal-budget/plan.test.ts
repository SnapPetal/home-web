import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  planPersonalBudget,
  readDesired,
  reconcilePersonalBudget,
  type AttachedNotification,
  type BudgetsApi,
  type DesiredBudget,
  type DesiredNotification,
  type LiveBudget,
  type LiveNotification,
  type LiveSubscriber,
  type NotificationState,
} from "./plan.ts";

const EMAIL = "thon.becker@gmail.com";
const TOPIC_PREFIX =
  "arn:aws:sns:us-east-1:664759038511:nextcloud-monitoring-stack-NextcloudRecoveryTopic";
const TOPIC = `${TOPIC_PREFIX}ABC123`;

function actual(threshold: number): DesiredNotification {
  return {
    NotificationType: "ACTUAL",
    ComparisonOperator: "GREATER_THAN",
    Threshold: threshold,
    ThresholdType: "PERCENTAGE",
  };
}

function desired(): DesiredBudget {
  return {
    accountId: "664759038511",
    budgetName: "Personal Budget",
    limitAmount: "135",
    limitUnit: "USD",
    alertEmail: EMAIL,
    monitoringTopicPrefix: TOPIC_PREFIX,
    notifications: [actual(60), actual(100)],
  };
}

function budget(amount = "175.0"): LiveBudget {
  return {
    BudgetName: "Personal Budget",
    BudgetLimit: { Amount: amount, Unit: "USD" },
    CostFilters: {},
    CostTypes: { IncludeTax: true, IncludeCredit: true },
    TimeUnit: "MONTHLY",
    TimePeriod: {
      Start: "2024-01-01T00:00:00+00:00",
      End: "2087-06-15T00:00:00+00:00",
    },
    CalculatedSpend: { ActualSpend: { Amount: "40", Unit: "USD" } },
    BudgetType: "COST",
    LastUpdatedTime: "2026-10-01T00:00:00+00:00",
    NotificationsWithSubscribers: [{ Notification: actual(60) }],
    HealthStatus: { Status: "HEALTHY" },
  };
}

function sixty(
  subscribers: LiveSubscriber[] = [
    { SubscriptionType: "EMAIL", Address: EMAIL },
  ],
): NotificationState {
  return {
    notification: {
      ...actual(60),
      Threshold: 60.0,
      NotificationState: "OK",
    },
    subscribers,
  };
}

class FakeBudgets implements BudgetsApi {
  budgets: LiveBudget[];
  notifications: NotificationState[];
  writes: string[] = [];
  failCreateNotification = false;

  constructor(existing?: LiveBudget, notifications: NotificationState[] = []) {
    this.budgets = existing ? [existing] : [];
    this.notifications = notifications;
  }

  async listBudgets(): Promise<LiveBudget[]> {
    return this.budgets.map((item) => ({ ...item }));
  }

  async listNotificationStates(): Promise<NotificationState[]> {
    return this.notifications.map((state) => ({
      notification: { ...state.notification },
      subscribers: state.subscribers.map((subscriber) => ({ ...subscriber })),
    }));
  }

  async createBudget(
    _accountId: string,
    created: LiveBudget,
    notifications: AttachedNotification[],
  ): Promise<void> {
    this.writes.push("create-budget");
    this.budgets = [created];
    this.notifications = notifications.map((item) => ({
      notification: item.notification,
      subscribers: item.subscribers,
    }));
  }

  async updateBudget(_accountId: string, updated: LiveBudget): Promise<void> {
    this.writes.push("update-budget");
    this.budgets = [updated];
  }

  async createNotification(
    _accountId: string,
    _budgetName: string,
    notification: DesiredNotification,
    subscribers: LiveSubscriber[],
  ): Promise<void> {
    if (this.failCreateNotification) {
      this.failCreateNotification = false;
      const error = new Error("already exists");
      error.name = "DuplicateRecordException";
      throw error;
    }
    this.writes.push(`create-notification:${notification.Threshold}`);
    this.notifications.push({ notification, subscribers });
  }

  async createSubscriber(
    _accountId: string,
    _budgetName: string,
    notification: LiveNotification,
    subscriber: LiveSubscriber,
  ): Promise<void> {
    this.writes.push(`create-subscriber:${notification.Threshold}`);
    const state = this.notifications.find(
      (item) =>
        Number(item.notification.Threshold) === Number(notification.Threshold),
    );
    if (!state) throw new Error("notification missing");
    state.subscribers.push(subscriber);
  }

  async deleteSubscriber(
    _accountId: string,
    _budgetName: string,
    notification: LiveNotification,
    subscriber: LiveSubscriber,
  ): Promise<void> {
    this.writes.push(
      `delete-subscriber:${notification.Threshold}:${subscriber.SubscriptionType}`,
    );
    const state = this.notifications.find(
      (item) =>
        Number(item.notification.Threshold) === Number(notification.Threshold),
    );
    if (!state) throw new Error("notification missing");
    state.subscribers = state.subscribers.filter(
      (item) =>
        item.SubscriptionType !== subscriber.SubscriptionType ||
        item.Address !== subscriber.Address,
    );
  }
}

describe("planPersonalBudget", () => {
  it("lowers 175 to 135 and adds the 100% email without rewriting 60%", () => {
    const actions = planPersonalBudget([budget()], [sixty()], desired());
    assert.deepEqual(
      actions.map((action) => action.type),
      ["update-budget", "create-notification"],
    );
    const update = actions[0];
    assert.equal(update.type, "update-budget");
    assert.deepEqual(update.budget.BudgetLimit, { Amount: "135", Unit: "USD" });
    assert.deepEqual(update.budget.CostTypes, {
      IncludeTax: true,
      IncludeCredit: true,
    });
    assert.deepEqual(update.budget.CostFilters, {});
    assert.equal(
      (update.budget.TimePeriod as { End: string }).End,
      "2087-06-15T00:00:00+00:00",
    );
    assert.equal(update.budget.CalculatedSpend, undefined);
    assert.equal(update.budget.LastUpdatedTime, undefined);
    assert.equal(update.budget.HealthStatus, undefined);
    assert.equal(update.budget.NotificationsWithSubscribers, undefined);
    const created = actions[1];
    assert.equal(created.type, "create-notification");
    assert.equal(created.notification.Threshold, 100);
    assert.deepEqual(created.subscribers, [
      { SubscriptionType: "EMAIL", Address: EMAIL },
    ]);
  });

  it("leaves an existing 60% email and a second subscriber in place", () => {
    const actions = planPersonalBudget(
      [budget("135")],
      [
        sixty([
          { SubscriptionType: "EMAIL", Address: "Thon.Becker@gmail.com" },
          {
            SubscriptionType: "SNS",
            Address: "arn:aws:sns:us-east-1:664759038511:other",
          },
        ]),
        {
          notification: { ...actual(100), NotificationState: "ALARM" },
          subscribers: [{ SubscriptionType: "EMAIL", Address: EMAIL }],
        },
      ],
      desired(),
    );
    assert.deepEqual(actions, []);
  });

  it("removes only the monitoring topic from the 60% alert", () => {
    const actions = planPersonalBudget(
      [budget("135.00")],
      [
        sixty([
          { SubscriptionType: "EMAIL", Address: EMAIL },
          { SubscriptionType: "SNS", Address: TOPIC },
          { SubscriptionType: "EMAIL", Address: "other@example.com" },
        ]),
      ],
      desired(),
    );
    assert.deepEqual(
      actions.map((action) => action.type),
      ["delete-subscriber", "create-notification"],
    );
    const removed = actions[0];
    assert.equal(removed.type, "delete-subscriber");
    assert.equal(removed.subscriber.Address, TOPIC);
    assert.equal(removed.notification.NotificationState, "OK");
    assert.equal(removed.notification.Threshold, 60);
  });

  it("does not treat an absolute 100 as the percentage alert", () => {
    const actions = planPersonalBudget(
      [budget("135")],
      [
        sixty(),
        {
          notification: {
            NotificationType: "ACTUAL",
            ComparisonOperator: "GREATER_THAN",
            Threshold: 100,
            ThresholdType: "ABSOLUTE_VALUE",
          },
          subscribers: [],
        },
      ],
      desired(),
    );
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, "create-notification");
  });

  it("keeps expression filters and drops the legacy pair", () => {
    const existing = budget("175");
    existing.FilterExpression = {
      Dimensions: { Key: "SERVICE", Values: ["Amazon EC2"] },
    };
    existing.Metrics = ["UnblendedCost"];
    const actions = planPersonalBudget([existing], [sixty()], desired());
    const update = actions[0];
    assert.equal(update.type, "update-budget");
    assert.deepEqual(update.budget.Metrics, ["UnblendedCost"]);
    assert.equal(update.budget.CostFilters, undefined);
    assert.equal(update.budget.CostTypes, undefined);
  });

  it("refuses auto-adjust, planned limits, and a non-monthly budget", () => {
    const auto = budget();
    auto.AutoAdjustData = { AutoAdjustType: "HISTORICAL" };
    assert.throws(
      () => planPersonalBudget([auto], [sixty()], desired()),
      /auto-adjusting/,
    );
    const planned = budget();
    planned.PlannedBudgetLimits = {
      "1712019600": { Amount: "175", Unit: "USD" },
    };
    assert.throws(
      () => planPersonalBudget([planned], [sixty()], desired()),
      /planned limits/,
    );
    const daily = budget();
    daily.TimeUnit = "DAILY";
    assert.throws(
      () => planPersonalBudget([daily], [sixty()], desired()),
      /MONTHLY/,
    );
  });

  it("creates the budget with both email notifications when it is missing", () => {
    const actions = planPersonalBudget([], [], desired());
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, "create-budget");
    if (actions[0].type !== "create-budget") return;
    assert.deepEqual(actions[0].budget.BudgetLimit, {
      Amount: "135",
      Unit: "USD",
    });
    assert.deepEqual(
      actions[0].notifications.map((item) => item.notification.Threshold),
      [60, 100],
    );
  });
});

describe("reconcilePersonalBudget", () => {
  it("is a no-op on the second run", async () => {
    const fake = new FakeBudgets(budget("175.0"), [sixty()]);
    const first = await reconcilePersonalBudget(fake, desired());
    assert.deepEqual(first, ["update-budget", "create-notification"]);
    assert.equal(fake.budgets[0].BudgetLimit?.Amount, "135");
    const second = await reconcilePersonalBudget(fake, desired());
    assert.deepEqual(second, []);
    assert.deepEqual(fake.writes, ["update-budget", "create-notification:100"]);
  });

  it("retries a duplicate notification create", async () => {
    const fake = new FakeBudgets(budget("135"), [sixty()]);
    fake.failCreateNotification = true;
    const applied = await reconcilePersonalBudget(fake, desired());
    assert.deepEqual(applied, ["create-notification"]);
    assert.equal(fake.notifications.length, 2);
  });

  it("frees a subscriber slot before adding the email on a full notification", async () => {
    const subscribers: LiveSubscriber[] = [];
    for (let i = 0; i < 9; i++) {
      subscribers.push({
        SubscriptionType: "EMAIL",
        Address: `user${i}@example.com`,
      });
    }
    subscribers.push({ SubscriptionType: "SNS", Address: TOPIC });
    const fake = new FakeBudgets(budget("135"), [
      sixty(subscribers),
      {
        notification: actual(100),
        subscribers: [{ SubscriptionType: "EMAIL", Address: EMAIL }],
      },
    ]);
    await reconcilePersonalBudget(fake, desired());
    assert.deepEqual(fake.writes, [
      "delete-subscriber:60:SNS",
      "create-subscriber:60",
    ]);
    const left = fake.notifications[0].subscribers;
    assert.equal(
      left.some((subscriber) => subscriber.Address === EMAIL),
      true,
    );
    assert.equal(
      left.some((subscriber) => subscriber.Address === TOPIC),
      false,
    );
    assert.equal(
      left.some((subscriber) => subscriber.Address === "user0@example.com"),
      true,
    );
  });
});

describe("readDesired", () => {
  it("reads the template properties", () => {
    const parsed = readDesired({
      AccountId: "664759038511",
      BudgetName: "Personal Budget",
      LimitAmount: "135",
      LimitUnit: "USD",
      AlertEmail: EMAIL,
      MonitoringTopicPrefix: TOPIC_PREFIX,
      Notifications: [actual(60), actual(100)],
    });
    assert.equal(parsed.limitAmount, "135");
    assert.deepEqual(
      parsed.notifications.map((item) => item.Threshold),
      [60, 100],
    );
  });

  it("rejects a notification that is not actual percentage spend", () => {
    assert.throws(
      () =>
        readDesired({
          AccountId: "664759038511",
          BudgetName: "Personal Budget",
          LimitAmount: "135",
          LimitUnit: "USD",
          AlertEmail: EMAIL,
          MonitoringTopicPrefix: TOPIC_PREFIX,
          Notifications: [
            {
              NotificationType: "FORECASTED",
              ComparisonOperator: "GREATER_THAN",
              Threshold: 100,
              ThresholdType: "PERCENTAGE",
            },
          ],
        }),
      /ACTUAL/,
    );
  });
});
