// Replaces the Lightsail instance firewall with the rules in the template.
// Delete is a no-op: the instance is retained, and closing its ports here
// would lock the host out when the stack resource is removed.
import {
  LightsailClient,
  NetworkProtocol,
  PutInstancePublicPortsCommand,
  type PortInfo,
} from "@aws-sdk/client-lightsail";

const PROTOCOLS = new Set<string>(Object.values(NetworkProtocol));

interface CustomResourceEvent {
  RequestType: "Create" | "Update" | "Delete";
  PhysicalResourceId?: string;
  ResourceProperties?: {
    InstanceName?: string;
    PortInfos?: unknown;
  };
}

function stringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value.length > 0 ? value : undefined;
}

function readProtocol(value: unknown, label: string): NetworkProtocol {
  if (typeof value === "string" && PROTOCOLS.has(value)) {
    return value as NetworkProtocol;
  }
  throw new Error(`${label} has no protocol`);
}

function readPortInfos(value: unknown): PortInfo[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("PortInfos must be a non-empty array");
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`PortInfos[${index}] is not an object`);
    }
    const port = entry as Record<string, unknown>;
    const fromPort = Number(port.fromPort);
    const toPort = Number(port.toPort);
    if (!Number.isInteger(fromPort) || !Number.isInteger(toPort)) {
      throw new Error(`PortInfos[${index}] has a non-integer port`);
    }
    const label = `PortInfos[${index}]`;
    const protocol = readProtocol(port.protocol, label);
    const info: PortInfo = {
      fromPort,
      toPort,
      protocol,
    };
    const cidrs = stringList(port.cidrs, `${label}.cidrs`);
    const ipv6Cidrs = stringList(port.ipv6Cidrs, `${label}.ipv6Cidrs`);
    const cidrListAliases = stringList(
      port.cidrListAliases,
      `${label}.cidrListAliases`,
    );
    // An omitted source is not "allow the world". Alias-only is the
    // Lightsail browser SSH rule. Filling in 0.0.0.0/0 here would undo it.
    if (!cidrs && !ipv6Cidrs && !cidrListAliases) {
      throw new Error(`${label} has no source`);
    }
    if (cidrs) info.cidrs = cidrs;
    if (ipv6Cidrs) info.ipv6Cidrs = ipv6Cidrs;
    if (cidrListAliases) info.cidrListAliases = cidrListAliases;
    return info;
  });
}

export async function handler(
  event: CustomResourceEvent,
): Promise<{ PhysicalResourceId: string }> {
  const instanceName = event.ResourceProperties?.InstanceName?.trim() ?? "";
  const physicalId =
    event.PhysicalResourceId ||
    (instanceName ? `${instanceName}-public-ports` : "lightsail-public-ports");
  if (event.RequestType === "Delete") {
    return { PhysicalResourceId: physicalId };
  }
  if (!instanceName) throw new Error("InstanceName is required");
  const portInfos = readPortInfos(event.ResourceProperties?.PortInfos);
  const region = process.env.AWS_REGION || "us-east-1";
  console.log(
    JSON.stringify({
      instanceName,
      ports: portInfos.map((port) => ({
        fromPort: port.fromPort,
        toPort: port.toPort,
        protocol: port.protocol,
        cidrs: port.cidrs?.length ?? 0,
        ipv6Cidrs: port.ipv6Cidrs?.length ?? 0,
        cidrListAliases: port.cidrListAliases ?? [],
      })),
    }),
  );
  const client = new LightsailClient({ region });
  await client.send(
    new PutInstancePublicPortsCommand({
      instanceName,
      portInfos,
    }),
  );
  return { PhysicalResourceId: `${instanceName}-public-ports` };
}
