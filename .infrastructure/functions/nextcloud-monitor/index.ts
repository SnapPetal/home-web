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

const INSTANCE_NAME = process.env.INSTANCE_NAME!;
const SNS_TOPIC_ARN = process.env.SNS_TOPIC_ARN!;
const REGION = process.env.REGION || "us-east-1";
const KUMA_STATUS_URL = process.env.KUMA_STATUS_URL;

const lightsail = new LightsailClient({ region: REGION });
const sns = new SNSClient({ region: REGION });

async function getInstanceState(): Promise<string> {
  const resp = await lightsail.send(
    new GetInstanceStateCommand({ instanceName: INSTANCE_NAME }),
  );
  return resp.state?.name ?? "unknown";
}

async function waitForState(
  target: string,
  timeoutMs: number = 90_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await getInstanceState();
    if (state === target) return;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(
    `Timed out waiting for instance to reach "${target}" state after ${timeoutMs}ms`,
  );
}

interface KumaHeartbeat {
  status: number;
  time: string;
  msg: string;
  ping: number;
}

async function checkKumaStatus(): Promise<string[]> {
  if (!KUMA_STATUS_URL) {
    console.log("KUMA_STATUS_URL not configured, skipping Kuma check.");
    return [];
  }

  const resp = await fetch(KUMA_STATUS_URL, { signal: AbortSignal.timeout(10_000) });
  if (!resp.ok) {
    console.log(`Kuma API returned ${resp.status}, treating as unreachable.`);
    return ["Kuma status page (unreachable)"];
  }

  const data = (await resp.json()) as {
    heartbeatList?: Record<string, KumaHeartbeat[]>;
    publicGroupList?: { monitorList: { id: number; name: string }[] }[];
  };
  const heartbeatList = data.heartbeatList ?? {};
  const downServices: string[] = [];

  for (const [monitorId, beats] of Object.entries(heartbeatList)) {
    if (beats.length === 0) continue;
    const latest = beats[beats.length - 1];
    if (latest.status === 0) {
      const monitorName =
        data.publicGroupList
          ?.flatMap((g) => g.monitorList)
          ?.find((m) => m.id === Number(monitorId))?.name ?? `monitor-${monitorId}`;
      downServices.push(monitorName);
    }
  }

  return downServices;
}

export async function handler(): Promise<void> {
  const now = new Date();
  const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);

  const metricResp = await lightsail.send(
    new GetInstanceMetricDataCommand({
      instanceName: INSTANCE_NAME,
      metricName: MetricName.StatusCheckFailed,
      period: 300,
      startTime: fiveMinAgo,
      endTime: now,
      unit: MetricUnit.Count,
      statistics: [MetricStatistic.Sum],
    }),
  );

  const datapoints = metricResp.metricData ?? [];
  const failedSum = datapoints.reduce((acc, dp) => acc + (dp.sum ?? 0), 0);

  // Check Kuma status (informational only — does not trigger restart)
  let downServices: string[] = [];
  try {
    downServices = await checkKumaStatus();
  } catch (err) {
    console.log(`Kuma check failed: ${err}`);
  }

  if (downServices.length > 0) {
    const message = [
      `Nextcloud Service Alert: ${INSTANCE_NAME}`,
      "",
      `Time: ${now.toISOString()}`,
      `The following Kuma-monitored services are DOWN:`,
      ...downServices.map((s) => `  - ${s}`),
      "",
      `Note: This is informational only. No instance restart was triggered.`,
      `Check Uptime Kuma for details.`,
    ].join("\n");

    await sns.send(
      new PublishCommand({
        TopicArn: SNS_TOPIC_ARN,
        Subject: `Nextcloud Alert: ${downServices.length} service(s) down`,
        Message: message,
      }),
    );

    console.log(`Kuma alert sent for: ${downServices.join(", ")}`);
  }

  if (failedSum === 0) {
    console.log("Instance is healthy, no action needed.");
    return;
  }

  console.log(`Status check failures detected (sum=${failedSum}). Recovering.`);

  const currentState = await getInstanceState();
  if (currentState !== "running") {
    console.log(
      `Instance is "${currentState}", not "running". Skipping recovery.`,
    );
    return;
  }

  console.log("Stopping instance...");
  await lightsail.send(
    new StopInstanceCommand({ instanceName: INSTANCE_NAME }),
  );
  await waitForState("stopped");
  console.log("Instance stopped.");

  console.log("Starting instance...");
  await lightsail.send(
    new StartInstanceCommand({ instanceName: INSTANCE_NAME }),
  );
  await waitForState("running");
  console.log("Instance started.");

  const message = [
    `Nextcloud Auto-Recovery: ${INSTANCE_NAME}`,
    "",
    `Time: ${now.toISOString()}`,
    `Status check failures detected: sum=${failedSum}`,
    `Action: Instance was stopped and restarted successfully.`,
  ].join("\n");

  await sns.send(
    new PublishCommand({
      TopicArn: SNS_TOPIC_ARN,
      Subject: `Nextcloud Recovery: ${INSTANCE_NAME} restarted`,
      Message: message,
    }),
  );

  console.log("Recovery complete. SNS notification sent.");
}
