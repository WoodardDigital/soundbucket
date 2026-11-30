#!/usr/bin/env node
import { runCli } from "./cli.js";
import { promptSecret, readAllStdin } from "./lib/prompt.js";

const code = await runCli(process.argv.slice(2), {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  env: process.env,
  readStdin: () => readAllStdin(),
  // Only offered on a terminal; otherwise `user create` insists on --password-stdin.
  promptSecret: process.stdin.isTTY ? promptSecret : undefined,
});
// `serve` keeps running (signal handlers installed); only set a code for one-shot commands.
if (code !== 0) process.exit(code);
