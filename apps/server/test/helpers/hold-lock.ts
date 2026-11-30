// Child process for lock tests: acquire the lock at argv[2], report, then wait to be killed.
import { acquireLock } from "../../src/lib/lock.js";

acquireLock(process.argv[2] as string);
process.stdout.write("locked\n");
setInterval(() => {}, 1_000);
