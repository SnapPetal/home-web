// Desired state for Personal Budget. budget-stack passes this in from the
// template. The handler applies it in place. AWS::Budgets::Budget is not used:
// CloudFormation replaces that resource when NotificationsWithSubscribers
// changes, and this budget name already exists.

export const SUBSCRIBER_LIMIT = 10;

const BUDGET_INPUT_KEYS = [
  "BudgetName",
  "BudgetLimit",
  "CostFilters",
  "CostTypes",
  "TimeUnit",
  "TimePeriod",
  "BudgetType",
  "FilterExpression",
  "Metrics",
  "BillingViewArn",
] as const;

export interface LiveSubscriber {
  SubscriptionType?: string;
  Address?: string;
}

export interface LiveNotification {
  NotificationType?: string;
  ComparisonOperator?: string;
  Threshold?: number;
  ThresholdType?: string;
  NotificationState?: string;
}

export interface NotificationState {
  notification: LiveNotification;
  subscribers: LiveSubscriber[];
}

export interface LiveBudget {
  BudgetName?: string;
  BudgetLimit?: { Amount?: string; Unit?: string };
  PlannedBudgetLimits?: Record<string, unknown>;
  BudgetType?: string;
  TimeUnit?: string;
  AutoAdjustData?: unknown;
  TimePeriod?: unknown;
  CostFilters?: unknown;
  CostTypes?: unknown;
  FilterExpression?: unknown;
  Metrics?: unknown;
  BillingViewArn?: string;
  [key: string]: unknown;
}

export interface DesiredNotification {
  NotificationType: "ACTUAL";
  ComparisonOperator: "GREATER_THAN";
  Threshold: number;
  ThresholdType: "PERCENTAGE";
}

export interface DesiredBudget {
  accountId: string;
  budgetName: string;
  limitAmount: string;
  limitUnit: "USD";
  alertEmail: string;
  monitoringTopicPrefix: string;
  notifications: DesiredNotification[];
}

export interface AttachedNotification {
  notification: DesiredNotification;
  subscribers: LiveSubscriber[];
}

export type BudgetAction =
  | {
      type: "create-budget";
      budget: LiveBudget;
      notifications: AttachedNotification[];
    }
  | { type: "update-budget"; budget: LiveBudget }
  | {
      type: "create-notification";
      notification: DesiredNotification;
      subscribers: LiveSubscriber[];
    }
  | {
      type: "create-subscriber";
      notification: LiveNotification;
      subscriber: LiveSubscriber;
    }
  | {
      type: "delete-subscriber";
      notification: LiveNotification;
      subscriber: LiveSubscriber;
    };

export interface BudgetsApi {
  listBudgets(accountId: string): Promise<LiveBudget[]>;
  listNotificationStates(
    accountId: string,
    budgetName: string,
  ): Promise<NotificationState[]>;
  createBudget(
    accountId: string,
    budget: LiveBudget,
    notifications: AttachedNotification[],
  ): Promise<void>;
  updateBudget(accountId: string, budget: LiveBudget): Promise<void>;
  createNotification(
    accountId: string,
    budgetName: string,
    notification: DesiredNotification,
    subscribers: LiveSubscriber[],
  ): Promise<void>;
  createSubscriber(
    accountId: string,
    budgetName: string,
    notification: LiveNotification,
    subscriber: LiveSubscriber,
  ): Promise<void>;
  deleteSubscriber(
    accountId: string,
    budgetName: string,
    notification: LiveNotification,
    subscriber: LiveSubscriber,
  ): Promise<void>;
}

export function isDuplicateRecord(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String(error.name) : "";
  const message = "message" in error ? String(error.message) : "";
  return (
    name.includes("DuplicateRecord") || message.includes("DuplicateRecord")
  );
}

function sameMoney(actual: string | undefined, wanted: string): boolean {
  const left = Number(actual);
  const right = Number(wanted);
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
}

function sameNotification(
  raw: LiveNotification,
  expected: DesiredNotification,
): boolean {
  if (raw.NotificationType !== expected.NotificationType) return false;
  if (raw.ComparisonOperator !== expected.ComparisonOperator) return false;
  if ((raw.ThresholdType || "PERCENTAGE") !== expected.ThresholdType) {
    return false;
  }
  const threshold = Number(raw.Threshold);
  return Number.isFinite(threshold) && threshold === expected.Threshold;
}

function isMonitoringTopic(address: string, prefix: string): boolean {
  return prefix.length > 0 && address.startsWith(prefix);
}

function hasEmail(subscribers: LiveSubscriber[], email: string): boolean {
  const wanted = email.toLowerCase();
  return subscribers.some(
    (subscriber) =>
      subscriber.SubscriptionType === "EMAIL" &&
      (subscriber.Address ?? "").toLowerCase() === wanted,
  );
}

function notificationIdentity(raw: LiveNotification): LiveNotification {
  const identity: LiveNotification = {
    NotificationType: raw.NotificationType,
    ComparisonOperator: raw.ComparisonOperator,
    Threshold: raw.Threshold,
  };
  if (raw.ThresholdType) identity.ThresholdType = raw.ThresholdType;
  if (raw.NotificationState) identity.NotificationState = raw.NotificationState;
  return identity;
}

function emailSubscriber(email: string): LiveSubscriber {
  return { SubscriptionType: "EMAIL", Address: email };
}

function requireFixedMonthlyCost(budget: LiveBudget, name: string): void {
  if (budget.BudgetType !== "COST") {
    throw new Error(`${name} BudgetType must stay COST`);
  }
  if (budget.TimeUnit !== "MONTHLY") {
    throw new Error(`${name} TimeUnit must stay MONTHLY`);
  }
  if (budget.AutoAdjustData) {
    throw new Error(
      `${name} is auto-adjusting. Refusing to set a fixed limit.`,
    );
  }
  const planned = budget.PlannedBudgetLimits;
  if (planned && Object.keys(planned).length > 0) {
    throw new Error(`${name} uses planned limits. Refusing to rewrite them.`);
  }
  if (budget.BudgetLimit?.Unit !== "USD") {
    throw new Error(`${name} limit unit must stay USD`);
  }
  if (!Number.isFinite(Number(budget.BudgetLimit?.Amount))) {
    throw new Error(`${name} limit amount is not a number`);
  }
}

function limitPayload(
  budget: LiveBudget,
  amount: string,
  unit: "USD",
): LiveBudget {
  const payload: Record<string, unknown> = {};
  for (const key of BUDGET_INPUT_KEYS) {
    if (budget[key] !== undefined) payload[key] = budget[key];
  }
  payload.BudgetLimit = { Amount: amount, Unit: unit };
  const hasExpression =
    payload.FilterExpression !== undefined || payload.Metrics !== undefined;
  const hasLegacy =
    payload.CostFilters !== undefined || payload.CostTypes !== undefined;
  if (hasExpression && hasLegacy) {
    if (
      payload.FilterExpression === undefined ||
      payload.Metrics === undefined
    ) {
      throw new Error(
        `${budget.BudgetName ?? "Personal Budget"} mixes filter styles. Refusing to update the limit.`,
      );
    }
    delete payload.CostFilters;
    delete payload.CostTypes;
  }
  return payload as LiveBudget;
}

function subscriberActions(
  notification: LiveNotification,
  subscribers: LiveSubscriber[],
  email: string,
  topicPrefix: string,
): BudgetAction[] {
  const identity = notificationIdentity(notification);
  const monitoring = subscribers.filter(
    (subscriber) =>
      subscriber.SubscriptionType === "SNS" &&
      isMonitoringTopic(subscriber.Address ?? "", topicPrefix),
  );
  const already = hasEmail(subscribers, email);
  const actions: BudgetAction[] = [];
  const pending = monitoring.flatMap((subscriber) =>
    subscriber.Address
      ? [{ SubscriptionType: "SNS", Address: subscriber.Address }]
      : [],
  );
  if (!already && subscribers.length >= SUBSCRIBER_LIMIT) {
    const freed = pending.shift();
    if (!freed) {
      throw new Error(
        "notification is full and has no monitoring-topic subscriber to replace",
      );
    }
    actions.push({
      type: "delete-subscriber",
      notification: identity,
      subscriber: freed,
    });
  }
  if (!already) {
    actions.push({
      type: "create-subscriber",
      notification: identity,
      subscriber: emailSubscriber(email),
    });
  }
  for (const subscriber of pending) {
    actions.push({
      type: "delete-subscriber",
      notification: identity,
      subscriber,
    });
  }
  return actions;
}

export function planPersonalBudget(
  budgets: LiveBudget[],
  notifications: NotificationState[],
  desired: DesiredBudget,
): BudgetAction[] {
  if (!desired.alertEmail) throw new Error("alert email is empty");
  const matches = budgets.filter(
    (budget) => budget.BudgetName === desired.budgetName,
  );
  if (matches.length > 1) {
    throw new Error(
      `Expected one budget named ${desired.budgetName}, found ${matches.length}`,
    );
  }
  if (matches.length === 0) {
    return [
      {
        type: "create-budget",
        budget: {
          BudgetName: desired.budgetName,
          BudgetLimit: {
            Amount: desired.limitAmount,
            Unit: desired.limitUnit,
          },
          BudgetType: "COST",
          TimeUnit: "MONTHLY",
        },
        notifications: desired.notifications.map((notification) => ({
          notification,
          subscribers: [emailSubscriber(desired.alertEmail)],
        })),
      },
    ];
  }
  const budget = matches[0];
  requireFixedMonthlyCost(budget, desired.budgetName);
  const actions: BudgetAction[] = [];
  if (!sameMoney(budget.BudgetLimit?.Amount, desired.limitAmount)) {
    actions.push({
      type: "update-budget",
      budget: limitPayload(budget, desired.limitAmount, desired.limitUnit),
    });
  }
  for (const spec of desired.notifications) {
    const found = notifications.filter((state) =>
      sameNotification(state.notification, spec),
    );
    if (found.length > 1) {
      throw new Error(
        `${desired.budgetName} has ${found.length} ${spec.NotificationType} ${spec.Threshold}% notifications`,
      );
    }
    if (found.length === 0) {
      actions.push({
        type: "create-notification",
        notification: spec,
        subscribers: [emailSubscriber(desired.alertEmail)],
      });
      continue;
    }
    actions.push(
      ...subscriberActions(
        found[0].notification,
        found[0].subscribers,
        desired.alertEmail,
        desired.monitoringTopicPrefix,
      ),
    );
  }
  return actions;
}

async function applyAction(
  client: BudgetsApi,
  desired: DesiredBudget,
  action: BudgetAction,
): Promise<void> {
  switch (action.type) {
    case "create-budget":
      await client.createBudget(
        desired.accountId,
        action.budget,
        action.notifications,
      );
      return;
    case "update-budget":
      await client.updateBudget(desired.accountId, action.budget);
      return;
    case "create-notification":
      await client.createNotification(
        desired.accountId,
        desired.budgetName,
        action.notification,
        action.subscribers,
      );
      return;
    case "create-subscriber":
      await client.createSubscriber(
        desired.accountId,
        desired.budgetName,
        action.notification,
        action.subscriber,
      );
      return;
    case "delete-subscriber":
      await client.deleteSubscriber(
        desired.accountId,
        desired.budgetName,
        action.notification,
        action.subscriber,
      );
      return;
    default: {
      const unexpected: never = action;
      throw new Error(`Unknown budget action ${JSON.stringify(unexpected)}`);
    }
  }
}

export async function reconcilePersonalBudget(
  client: BudgetsApi,
  desired: DesiredBudget,
): Promise<string[]> {
  const applied: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const budgets = await client.listBudgets(desired.accountId);
    const exists = budgets.some(
      (budget) => budget.BudgetName === desired.budgetName,
    );
    const notifications = exists
      ? await client.listNotificationStates(
          desired.accountId,
          desired.budgetName,
        )
      : [];
    const actions = planPersonalBudget(budgets, notifications, desired);
    if (actions.length === 0) return applied;
    try {
      for (const action of actions) {
        await applyAction(client, desired, action);
        applied.push(action.type);
      }
      return applied;
    } catch (error) {
      if (!isDuplicateRecord(error) || pass === 2) throw error;
    }
  }
  return applied;
}

function readNotification(value: unknown, index: number): DesiredNotification {
  if (!value || typeof value !== "object") {
    throw new Error(`Notifications[${index}] is not an object`);
  }
  const entry = value as Record<string, unknown>;
  const threshold = Number(entry.Threshold);
  if (
    entry.NotificationType !== "ACTUAL" ||
    entry.ComparisonOperator !== "GREATER_THAN" ||
    entry.ThresholdType !== "PERCENTAGE" ||
    !Number.isFinite(threshold)
  ) {
    throw new Error(
      `Notifications[${index}] must be ACTUAL GREATER_THAN a percentage`,
    );
  }
  return {
    NotificationType: "ACTUAL",
    ComparisonOperator: "GREATER_THAN",
    Threshold: threshold,
    ThresholdType: "PERCENTAGE",
  };
}

function readNotifications(value: unknown): DesiredNotification[] {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Notifications must be a non-empty array");
  }
  return parsed.map((entry, index) => readNotification(entry, index));
}

export function readDesired(
  properties: Record<string, unknown> | undefined,
): DesiredBudget {
  const accountId = String(properties?.AccountId ?? "");
  const budgetName = String(properties?.BudgetName ?? "");
  const limitAmount = String(properties?.LimitAmount ?? "");
  const limitUnit = String(properties?.LimitUnit ?? "");
  const alertEmail = String(properties?.AlertEmail ?? "");
  const monitoringTopicPrefix = String(properties?.MonitoringTopicPrefix ?? "");
  if (!/^\d{12}$/.test(accountId)) throw new Error("AccountId is required");
  if (!budgetName) throw new Error("BudgetName is required");
  if (!Number.isFinite(Number(limitAmount))) {
    throw new Error("LimitAmount is not a number");
  }
  if (limitUnit !== "USD") throw new Error("LimitUnit must be USD");
  if (!alertEmail.includes("@")) throw new Error("AlertEmail is required");
  if (!monitoringTopicPrefix.startsWith("arn:aws:sns:")) {
    throw new Error("MonitoringTopicPrefix is required");
  }
  return {
    accountId,
    budgetName,
    limitAmount,
    limitUnit: "USD",
    alertEmail,
    monitoringTopicPrefix,
    notifications: readNotifications(properties?.Notifications),
  };
}
