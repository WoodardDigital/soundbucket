import { createFakes } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const fakes = await createFakes(config);
const port = await fakes.listen(config.port);
console.log(`[fakes] listening on :${port} (public base ${config.publicBase})`);

const stop = () => void fakes.close().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
