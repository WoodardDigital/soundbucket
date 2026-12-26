import { parentPort, workerData } from "node:worker_threads";
import { checkDatabaseFile } from "../db/check.js";

// Runs the full integrity_check, foreign_key_check and table counts off the main thread.
parentPort?.postMessage(checkDatabaseFile((workerData as { path: string }).path));
