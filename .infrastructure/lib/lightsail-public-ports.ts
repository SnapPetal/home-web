import { Duration, CustomResource, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cr from "aws-cdk-lib/custom-resources";
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from "./cloudflare-cidrs";

// SearXNG and Ente are container services; they have no instance firewall.

/**
 * SSH for the Lightsail browser console only.
 * `lightsail-connect` is the only alias Lightsail supports. Do not add
 * 0.0.0.0/0 or ::/0; an omitted CIDR list is not filled in with those.
 */
export function browserSshPort(): lightsail.CfnInstance.PortProperty {
  return {
    fromPort: 22,
    toPort: 22,
    protocol: "tcp",
    cidrListAliases: ["lightsail-connect"],
  };
}

function cloudflareTcpPort(port: number): lightsail.CfnInstance.PortProperty {
  return {
    fromPort: port,
    toPort: port,
    protocol: "tcp",
    cidrs: CLOUDFLARE_IPV4,
    ipv6Cidrs: CLOUDFLARE_IPV6,
  };
}

function publicTcpPort(port: number): lightsail.CfnInstance.PortProperty {
  return {
    fromPort: port,
    toPort: port,
    protocol: "tcp",
    cidrs: ["0.0.0.0/0"],
    ipv6Cidrs: ["::/0"],
  };
}

/**
 * TCP 80 and 443 from Cloudflare, plus browser SSH.
 * Port 80 stays open. nginx on these hosts redirects HTTP to HTTPS, and
 * the firewalls already allow it. Cloudflare Full (strict) uses 443.
 */
export function cloudflareProxiedInstancePorts(): lightsail.CfnInstance.PortProperty[] {
  return [cloudflareTcpPort(80), cloudflareTcpPort(443), browserSshPort()];
}

/**
 * Browser SSH only. personal-web uses this once cloudflared is serving.
 * The tunnel dials out, so 80 and 443 are not public ports.
 */
export function browserSshOnlyInstancePorts(): lightsail.CfnInstance.PortProperty[] {
  return [browserSshPort()];
}

/**
 * Inbound SMTP, submission, IMAPS, and the web UI / Let's Encrypt HTTP-01 check.
 * POP3 (110/995), cleartext IMAP (143), and ManageSieve (4190) stay closed.
 * See mailcow/README.md. SSH is the shared browser-console rule.
 */
export function mailcowInstancePorts(): lightsail.CfnInstance.PortProperty[] {
  return [
    publicTcpPort(25),
    publicTcpPort(465),
    publicTcpPort(587),
    publicTcpPort(993),
    publicTcpPort(80),
    publicTcpPort(443),
    browserSshPort(),
  ];
}

function portInfo(
  port: lightsail.CfnInstance.PortProperty,
): Record<string, unknown> {
  return {
    fromPort: port.fromPort,
    toPort: port.toPort,
    protocol: port.protocol,
    ...(port.cidrs ? { cidrs: port.cidrs } : {}),
    ...(port.ipv6Cidrs ? { ipv6Cidrs: port.ipv6Cidrs } : {}),
    ...(port.cidrListAliases ? { cidrListAliases: port.cidrListAliases } : {}),
  };
}

/**
 * `networking.ports` on the instance sets the firewall at create time and
 * when that property changes. CloudFormation does not reapply it while the
 * template is unchanged, so a rule opened in the console stays open.
 * PutInstancePublicPorts replaces the whole set. Create and update of this
 * resource call it. Delete does not: the instance is retained.
 */
export function enforceInstancePublicPorts(
  instance: lightsail.CfnInstance,
  ports: lightsail.CfnInstance.PortProperty[],
): void {
  const instanceName = instance.instanceName;
  if (!instanceName) {
    throw new Error("Lightsail instanceName is required to set public ports");
  }
  const stack = Stack.of(instance);
  const fnLog = new logs.LogGroup(stack, "InstancePublicPortsFnLog", {
    retention: logs.RetentionDays.TWO_WEEKS,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const fn = new nodejs.NodejsFunction(stack, "InstancePublicPortsFn", {
    entry: path.join(__dirname, "../functions/lightsail-public-ports/index.ts"),
    handler: "handler",
    runtime: lambda.Runtime.NODEJS_26_X,
    architecture: lambda.Architecture.X86_64,
    bundling: {
      // Node.js 26 Lambda does not include the AWS SDK.
      bundleAwsSDK: true,
    },
    timeout: Duration.seconds(60),
    memorySize: 256,
    logGroup: fnLog,
    description: `Replace the ${instanceName} Lightsail firewall with the rules in this stack.`,
  });
  // Lightsail authorizes this call on the instance ARN, which is
  // arn:aws:lightsail:region:account:Instance/<uuid>. Instance/<name>
  // does not match. GetInstance is not called.
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      sid: "PutInstancePublicPorts",
      actions: ["lightsail:PutInstancePublicPorts"],
      resources: [instance.attrInstanceArn],
    }),
  );

  const providerLog = new logs.LogGroup(
    stack,
    "InstancePublicPortsProviderLog",
    {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    },
  );
  const provider = new cr.Provider(stack, "InstancePublicPortsProvider", {
    onEventHandler: fn,
    logGroup: providerLog,
  });
  const resource = new CustomResource(stack, "InstancePublicPorts", {
    serviceToken: provider.serviceToken,
    properties: {
      InstanceName: instanceName,
      PortInfos: ports.map(portInfo),
    },
  });
  resource.node.addDependency(instance);
}
