import { Fn } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as zlib from "zlib";
import { assertSsmUserData, ssmRegisterOuterLines } from "./ssm-hybrid";

/**
 * Lightsail runs user data with /bin/sh and caps it at 16 KB.
 * Gzip the bash script so the launch script stays under that cap.
 * mtime 0 keeps the gzip bytes stable across synths.
 */
export function gzipBashForLightsail(
  script: string,
  decodedPath: string,
): string {
  const payload = zlib
    .gzipSync(Buffer.from(script, "utf8"), {
      mtime: 0,
    } as zlib.ZlibOptions)
    .toString("base64")
    .match(/.{1,76}/g)
    ?.join("\n");
  if (!payload) {
    throw new Error(
      `Lightsail user-data gzip payload is empty for ${decodedPath}`,
    );
  }
  return [
    "#!/bin/bash",
    "set -euo pipefail",
    `base64 -d <<'B64' | gzip -d > ${decodedPath}`,
    payload,
    "B64",
    `bash ${decodedPath}`,
    "",
  ].join("\n");
}

export function assertLightsailUserDataFits(
  label: string,
  userData: string,
): void {
  const bytes = Buffer.byteLength(userData, "utf8");
  if (bytes > 16384) {
    throw new Error(
      `${label} user data is ${bytes} bytes; Lightsail allows 16384`,
    );
  }
}

export interface LightsailLaunchUserDataProps {
  label: string;
  instanceName: string;
  launchScript: string;
  decodedPath: string;
  wrapperPath: string;
  heredocDelimiter: string;
  keyDir: string;
  accessKey: iam.CfnAccessKey;
  postKeyCommands: string[];
  postSsmCommands?: string[];
}

/**
 * Build the outer /bin/sh wrapper that writes the gzipped bash launch script,
 * installs the instance reader access key, starts the apply timers, registers
 * SSM hybrid, and shreds the temporary wrapper. Validated against the SSM
 * assertions and Lightsail's 16 KB user-data limit from the exact same lines.
 */
export function buildLightsailLaunchUserData(
  props: LightsailLaunchUserDataProps,
): string {
  const registerOnBoot = ssmRegisterOuterLines(props.instanceName);
  const bootstrap = gzipBashForLightsail(
    props.launchScript.endsWith("\n")
      ? props.launchScript
      : `${props.launchScript}\n`,
    props.decodedPath,
  );
  const header = `cat > ${props.wrapperPath} <<'${props.heredocDelimiter}'\n`;
  const footer = [
    `${props.heredocDelimiter}`,
    `chmod 700 ${props.wrapperPath}`,
    `bash ${props.wrapperPath}`,
    "rc=$?",
    `shred -u ${props.wrapperPath}`,
    `rm -f ${props.decodedPath}`,
    "exit $rc",
    "",
  ].join("\n");

  const bodyLines = (keyIdExpr: string, keySecretExpr: string): string =>
    [
      `printf '%s' '${keyIdExpr}' > ${props.keyDir}/reader-access-key-id`,
      `printf '%s' '${keySecretExpr}' > ${props.keyDir}/reader-secret-access-key`,
      `chmod 600 ${props.keyDir}/reader-access-key-id ${props.keyDir}/reader-secret-access-key`,
      ...props.postKeyCommands,
      registerOnBoot,
      ...(props.postSsmCommands ?? []),
      "",
    ].join("\n");

  // Resolved reader keys are about 20 and 40 characters. The check includes
  // the outer shell wrapper Lightsail actually receives.
  const preview = [
    header,
    bootstrap,
    bodyLines("A".repeat(20), "B".repeat(40)),
    footer,
  ].join("");
  assertSsmUserData(props.label, preview, props.instanceName);
  assertLightsailUserDataFits(props.label, preview);

  return Fn.join("", [
    header,
    bootstrap,
    Fn.sub(bodyLines("${ReaderAccessKeyId}", "${ReaderSecretAccessKey}"), {
      ReaderAccessKeyId: props.accessKey.ref,
      ReaderSecretAccessKey: props.accessKey.attrSecretAccessKey,
    }),
    footer,
  ]);
}
