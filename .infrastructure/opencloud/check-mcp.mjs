// Run inside the MCP container, from /app. Reports counts, never credentials or content.
import { readFileSync } from "node:fs";
import { loadConfig } from "./dist/config.js";
import { SecretCache } from "./dist/secrets.js";
import { OpenCloudApi } from "./dist/api.js";
process.env.AWS_ACCESS_KEY_ID = readFileSync(
  "/run/secrets/aws-access-key-id",
  "utf8",
).trim();
process.env.AWS_SECRET_ACCESS_KEY = readFileSync(
  "/run/secrets/aws-secret-access-key",
  "utf8",
).trim();
try {
  const config = loadConfig();
  const cache = new SecretCache(config);
  await cache.refresh();
  const api = new OpenCloudApi(config, () => cache.credentials());
  const spaces = await api.listSpaces();
  const calendars = await api.listCalendars();
  const firstSpace = spaces.value?.[0];
  let directoryEntries;
  if (firstSpace?.id)
    directoryEntries = (
      await api.listFiles(
        "/dav/spaces/" + encodeURIComponent(firstSpace.id) + "/",
      )
    ).length;
  console.log(
    JSON.stringify({
      ok: true,
      spaces: spaces.value?.length,
      calendars: calendars.length,
      directoryEntries,
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : "Readiness check failed",
    }),
  );
  process.exitCode = 1;
}
