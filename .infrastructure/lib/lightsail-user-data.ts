import * as zlib from "zlib";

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
