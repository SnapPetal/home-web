import { loadConfig } from "./config.js";
import { createApp } from "./http.js";
import { errorName, logError, logInfo } from "./log.js";
import { createSecretsClient, SecretCache } from "./secrets.js";

const config = loadConfig();
const cache = new SecretCache(config, createSecretsClient(config));
const app = createApp(config, cache);

await cache.refresh();
cache.start();

const server = app.listen(config.port, config.host, () => {
  logInfo({ msg: "listening", path: `${config.host}:${config.port}` });
});

function shutdown(): void {
  cache.stop();
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("unhandledRejection", (error) => {
  logError({ msg: "unhandled rejection", errorName: errorName(error) });
});
