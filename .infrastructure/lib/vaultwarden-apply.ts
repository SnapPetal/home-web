import * as fs from "fs";
import * as path from "path";
import { CONFIG } from "./config";

export const VAULTWARDEN_APPLY_DOCUMENT = "Homeweb-VaultwardenApply";

export function vaultwardenApplyInstallCommand(): string {
  const source = fs.readFileSync(
    path.join(__dirname, "../vaultwarden/user-data.sh"),
    "utf8",
  );
  const marker = "cat >/usr/local/sbin/vaultwarden-apply <<'EOF'\n";
  const start = source.indexOf(marker);
  const end = source.indexOf("\nEOF\n", start + marker.length);
  if (start < 0 || end < 0)
    throw new Error("Vaultwarden apply script not found");
  const script = [
    ["__RUNTIME_SECRET_ID__", CONFIG.vaultwarden.runtimeSecretName],
    ["__AWS_REGION__", CONFIG.region],
    ["__DOMAIN__", CONFIG.vaultwarden.domainName],
    ["__DB_NAME__", CONFIG.vaultwarden.databaseDbName],
  ].reduce(
    (text, [token, value]) => text.split(token).join(value),
    source.slice(start + marker.length, end),
  );
  if (script.includes("__"))
    throw new Error("Unresolved Vaultwarden apply placeholder");
  return [
    "#!/bin/bash",
    "set -euo pipefail",
    "test -d /vw-data && test -s /vw-data/rsa_key.pem",
    "cat >/usr/local/sbin/vaultwarden-apply <<'VAULTWARDEN_APPLY_EOF'",
    script,
    "VAULTWARDEN_APPLY_EOF",
    "chmod 755 /usr/local/sbin/vaultwarden-apply",
    "systemctl start vaultwarden-apply.service",
    "",
  ].join("\n");
}
