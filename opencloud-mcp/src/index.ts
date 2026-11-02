import { loadConfig } from "./config.js";
import { SecretCache } from "./secrets.js";
import { createApp } from "./http.js";
const config = loadConfig();
const cache = new SecretCache(config);
await cache.refresh();
cache.start();
const server = createApp(config, cache).listen(config.port, config.host);
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    cache.stop();
    server.close(() => process.exit(0));
  });
