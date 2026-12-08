/**
 * Logging that cannot leak: the token and the cookies are never passed in, and every line is also
 * scrubbed of anything shaped like a worker token. Only short codes and counts are logged.
 */
const TOKEN = /sbw_[A-Za-z0-9_-]{20,}/g;

export type Logger = (level: "info" | "warn" | "error", msg: string, fields?: object) => void;

export const scrub = (s: string): string => s.replace(TOKEN, "sbw_[redacted]");

export function createLogger(write: (line: string) => void = (l) => console.log(l)): Logger {
  return (level, msg, fields) => {
    write(scrub(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields })));
  };
}
