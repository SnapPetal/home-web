import {
  LightsailClient,
  GetInstanceMetricDataCommand,
  GetInstanceStateCommand,
  StopInstanceCommand,
  StartInstanceCommand,
  MetricName,
  MetricStatistic,
  MetricUnit,
} from "@aws-sdk/client-lightsail";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";

const INSTANCE_NAMES = process.env.INSTANCE_NAMES!.split(",")
  .map((name) => name.trim())
  .filter(Boolean);
const SNS_TOPIC_ARN = process.env.SNS_TOPIC_ARN!;
const REGION = process.env.REGION || "us-east-1";

const lightsail = new LightsailClient({ region: REGION });
const sns = new SNSClient({ region: REGION });

async function getInstanceState(instanceName: string): Promise<string> {
  const resp = await lightsail.send(
    new GetInstanceStateCommand({ instanceName }),
  );
  return resp.state?.name ?? "unknown";
}

async function waitForState(
  instanceName: string,
  target: string,
  timeoutMs: number = 90_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await getInstanceState(instanceName);
    if (state === target) return;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(
    `Timed out waiting for ${instanceName} to reach "${target}" state after ${timeoutMs}ms`,
  );
}

async function checkInstance(instanceName: string, now: Date): Promise<void> {
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);

  const metricResp = await lightsail.send(
    new GetInstanceMetricDataCommand({
      instanceName,
      metricName: MetricName.StatusCheckFailed,
      period: 300,
      startTime: oneHourAgo,
      endTime: now,
      unit: MetricUnit.Count,
      statistics: [MetricStatistic.Sum],
    }),
  );

  const datapoints = metricResp.metricData ?? [];
  const failedSum = datapoints.reduce((acc, dp) => acc + (dp.sum ?? 0), 0);

  if (failedSum === 0) {
    console.log(`${instanceName} is healthy, no action needed.`);
    return;
  }

  console.log(
    `${instanceName}: status check failures detected (sum=${failedSum}). Recovering.`,
  );

  const currentState = await getInstanceState(instanceName);
  if (currentState !== "running") {
    console.log(
      `${instanceName} is "${currentState}", not "running". Skipping recovery.`,
    );
    return;
  }

  console.log(`Stopping ${instanceName}...`);
  await lightsail.send(new StopInstanceCommand({ instanceName }));
  await waitForState(instanceName, "stopped");
  console.log(`${instanceName} stopped.`);

  console.log(`Starting ${instanceName}...`);
  await lightsail.send(new StartInstanceCommand({ instanceName }));
  await waitForState(instanceName, "running");
  console.log(`${instanceName} started.`);

  const message = [
    `Lightsail Auto-Recovery: ${instanceName}`,
    "",
    `Time: ${now.toISOString()}`,
    `Status check failures detected: sum=${failedSum}`,
    `Action: Instance was stopped and restarted successfully.`,
  ].join("\n");

  await sns.send(
    new PublishCommand({
      TopicArn: SNS_TOPIC_ARN,
      Subject: `Lightsail Recovery: ${instanceName} restarted`,
      Message: message,
    }),
  );

  console.log(`${instanceName}: recovery complete. SNS notification sent.`);
}

export async function handler(): Promise<void> {
  const now = new Date();
  const failures: string[] = [];

  for (const instanceName of INSTANCE_NAMES) {
    try {
      await checkInstance(instanceName, now);
    } catch (err) {
      console.error(`${instanceName}: check failed`, err);
      failures.push(instanceName);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Monitor failed for: ${failures.join(", ")}`);
  }
}
