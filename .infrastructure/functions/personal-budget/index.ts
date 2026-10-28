// Reconciles Personal Budget during stack create and update.
// Delete is a no-op: removing the stack leaves the budget and its alerts.
import {
  BudgetsClient,
  CreateBudgetCommand,
  CreateNotificationCommand,
  CreateSubscriberCommand,
  DeleteSubscriberCommand,
  DescribeBudgetsCommand,
  DescribeNotificationsForBudgetCommand,
  DescribeSubscribersForNotificationCommand,
  UpdateBudgetCommand,
  type Budget,
  type Notification,
  type Subscriber,
} from "@aws-sdk/client-budgets";
import {
  readDesired,
  reconcilePersonalBudget,
  type AttachedNotification,
  type BudgetsApi,
  type DesiredNotification,
  type LiveBudget,
  type LiveNotification,
  type LiveSubscriber,
  type NotificationState,
} from "./plan";

interface CustomResourceEvent {
  RequestType: "Create" | "Update" | "Delete";
  PhysicalResourceId?: string;
  ResourceProperties?: Record<string, unknown>;
}

function isThrottle(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name.includes("Throttl") || name.includes("TooManyRequests");
}

class SdkBudgets implements BudgetsApi {
  private readonly client = new BudgetsClient({
    region: process.env.AWS_REGION || "us-east-1",
  });

  private async retry<T>(run: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        return await run();
      } catch (error) {
        last = error;
        if (!isThrottle(error) || attempt === 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
    throw last instanceof Error ? last : new Error("Budgets API failed");
  }

  async listBudgets(accountId: string): Promise<LiveBudget[]> {
    const items: LiveBudget[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.retry(() =>
        this.client.send(
          new DescribeBudgetsCommand({
            AccountId: accountId,
            NextToken: nextToken,
          }),
        ),
      );
      for (const budget of page.Budgets ?? []) items.push(budget as LiveBudget);
      nextToken = page.NextToken;
    } while (nextToken);
    return items;
  }

  async listNotificationStates(
    accountId: string,
    budgetName: string,
  ): Promise<NotificationState[]> {
    const notifications: LiveNotification[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.retry(() =>
        this.client.send(
          new DescribeNotificationsForBudgetCommand({
            AccountId: accountId,
            BudgetName: budgetName,
            NextToken: nextToken,
          }),
        ),
      );
      notifications.push(...(page.Notifications ?? []));
      nextToken = page.NextToken;
    } while (nextToken);
    const states: NotificationState[] = [];
    for (const notification of notifications) {
      states.push({
        notification,
        subscribers: await this.listSubscribers(
          accountId,
          budgetName,
          notification,
        ),
      });
    }
    return states;
  }

  private async listSubscribers(
    accountId: string,
    budgetName: string,
    notification: LiveNotification,
  ): Promise<LiveSubscriber[]> {
    const items: LiveSubscriber[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.retry(() =>
        this.client.send(
          new DescribeSubscribersForNotificationCommand({
            AccountId: accountId,
            BudgetName: budgetName,
            Notification: notification as Notification,
            NextToken: nextToken,
          }),
        ),
      );
      items.push(...(page.Subscribers ?? []));
      nextToken = page.NextToken;
    } while (nextToken);
    return items;
  }

  async createBudget(
    accountId: string,
    budget: LiveBudget,
    notifications: AttachedNotification[],
  ): Promise<void> {
    console.log(
      JSON.stringify({
        action: "create-budget",
        budget: budget.BudgetName,
        amount: budget.BudgetLimit?.Amount,
      }),
    );
    await this.retry(() =>
      this.client.send(
        new CreateBudgetCommand({
          AccountId: accountId,
          Budget: budget as Budget,
          NotificationsWithSubscribers: notifications.map((item) => ({
            Notification: item.notification as Notification,
            Subscribers: item.subscribers as Subscriber[],
          })),
        }),
      ),
    );
  }

  async updateBudget(accountId: string, budget: LiveBudget): Promise<void> {
    console.log(
      JSON.stringify({
        action: "update-budget",
        budget: budget.BudgetName,
        amount: budget.BudgetLimit?.Amount,
      }),
    );
    await this.retry(() =>
      this.client.send(
        new UpdateBudgetCommand({
          AccountId: accountId,
          NewBudget: budget as Budget,
        }),
      ),
    );
  }

  async createNotification(
    accountId: string,
    budgetName: string,
    notification: DesiredNotification,
    subscribers: LiveSubscriber[],
  ): Promise<void> {
    console.log(
      JSON.stringify({
        action: "create-notification",
        budget: budgetName,
        threshold: notification.Threshold,
      }),
    );
    await this.retry(() =>
      this.client.send(
        new CreateNotificationCommand({
          AccountId: accountId,
          BudgetName: budgetName,
          Notification: notification,
          Subscribers: subscribers as Subscriber[],
        }),
      ),
    );
  }

  async createSubscriber(
    accountId: string,
    budgetName: string,
    notification: LiveNotification,
    subscriber: LiveSubscriber,
  ): Promise<void> {
    console.log(
      JSON.stringify({
        action: "create-subscriber",
        budget: budgetName,
        threshold: notification.Threshold,
        subscriptionType: subscriber.SubscriptionType,
      }),
    );
    await this.retry(() =>
      this.client.send(
        new CreateSubscriberCommand({
          AccountId: accountId,
          BudgetName: budgetName,
          Notification: notification as Notification,
          Subscriber: subscriber as Subscriber,
        }),
      ),
    );
  }

  async deleteSubscriber(
    accountId: string,
    budgetName: string,
    notification: LiveNotification,
    subscriber: LiveSubscriber,
  ): Promise<void> {
    console.log(
      JSON.stringify({
        action: "delete-subscriber",
        budget: budgetName,
        threshold: notification.Threshold,
        subscriptionType: subscriber.SubscriptionType,
      }),
    );
    await this.retry(() =>
      this.client.send(
        new DeleteSubscriberCommand({
          AccountId: accountId,
          BudgetName: budgetName,
          Notification: notification as Notification,
          Subscriber: subscriber as Subscriber,
        }),
      ),
    );
  }
}

export async function handler(
  event: CustomResourceEvent,
): Promise<{ PhysicalResourceId: string }> {
  const budgetName = String(event.ResourceProperties?.BudgetName ?? "");
  const physicalId =
    event.PhysicalResourceId || budgetName || "personal-budget";
  if (event.RequestType === "Delete") {
    console.log("Delete leaves Personal Budget in place.");
    return { PhysicalResourceId: physicalId };
  }
  const desired = readDesired(event.ResourceProperties);
  const applied = await reconcilePersonalBudget(new SdkBudgets(), desired);
  console.log(JSON.stringify({ budget: desired.budgetName, applied }));
  return { PhysicalResourceId: desired.budgetName };
}
