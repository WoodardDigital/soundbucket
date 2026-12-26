/** Build files the service worker leaves out of its precache (vite.config.ts, `precacheSkip`). */
declare module "virtual:sb-precache-skip" {
  const files: string[];
  export default files;
}
