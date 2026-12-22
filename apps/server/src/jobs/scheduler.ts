import { Cron } from "croner";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";

export interface SchedulerDeps {
  backup: {
    create(reason: string): Promise<unknown>;
    verify(): Promise<{ ok: boolean }>;
    list(): Promise<{ date: Date }[]>;
  };
  logger: Logger;
  metrics: Pick<Metrics, "backupFailures"> & Partial<Pick<Metrics, "housekeepingFailures">>;
  /** Daily cleanup of expired sessions, challenges, invites, resets and old audit events. */
  housekeeping?: { run(): unknown };
  /** Default `40 4 * * *` (daily). */
  housekeepingCron?: string;
  /** Scheduled reconcile scan of every library (`SB_SCAN_CRON`). Starts background jobs only. */
  scan?: { cron: string; run(): void };
  /** Optional MusicBrainz enrichment pass (`SB_MUSICBRAINZ_CRON`); absent when the feature is off. */
  enrich?: { cron: string; run(): Promise<unknown> };
  /** Phase 4: poll due podcast feeds, then retention and the preserve queue (`SB_PODCAST_POLL_CRON`). */
  podcasts?: { cron: string; run(): Promise<unknown> };
  /** Snippet sharing: hourly purge of ended links' clip files and old rows. */
  shares?: { cron: string; run(): Promise<unknown> };
  /** Delay of the first podcast pass after startup. Default 30 s. */
  podcastStartDelayMs?: number;
  cron: string;
  verifyCron: string;
  maxAgeHours: number;
  now?: () => Date;
  /** Delay of the startup catch-up backup after listen. Default 60 s. */
  catchUpDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class Scheduler {
  private jobs: Cron[] = [];
  private timer: { cancel(): void } | undefined;
  private podcastTimer: { cancel(): void } | undefined;
  private stopped = false;

  constructor(private readonly deps: SchedulerDeps) {}

  start(): void {
    const { cron, verifyCron, logger } = this.deps;
    const opts = { protect: true, catch: false } as const;
    this.jobs.push(
      new Cron(cron, { ...opts, name: "backup" }, () => this.runBackupJob("scheduled")),
      new Cron(verifyCron, { ...opts, name: "verify" }, () => this.runVerifyJob()),
    );
    if (this.deps.housekeeping) {
      this.jobs.push(
        new Cron(
          this.deps.housekeepingCron ?? "40 4 * * *",
          { ...opts, name: "housekeeping" },
          () => this.runHousekeepingJob(),
        ),
      );
    }
    if (this.deps.scan) {
      this.jobs.push(
        new Cron(this.deps.scan.cron, { ...opts, name: "scan" }, () => this.runScanJob()),
      );
    }
    if (this.deps.enrich) {
      const enrich = this.deps.enrich;
      this.jobs.push(
        new Cron(enrich.cron, { ...opts, name: "musicbrainz" }, async () => {
          try {
            await enrich.run();
          } catch (err) {
            this.deps.logger.error({ err: msg(err) }, "enrichment pass failed");
          }
        }),
      );
    }
    const set =
      this.deps.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return { cancel: () => clearTimeout(t) };
      });
    if (this.deps.podcasts) {
      const pod = this.deps.podcasts;
      this.jobs.push(
        new Cron(pod.cron, { ...opts, name: "podcasts" }, () => this.runPodcastJob(pod)),
      );
      // A short delayed first pass after startup, so a restart does not wait for the next tick.
      this.podcastTimer = set(
        () => void this.runPodcastJob(pod),
        this.deps.podcastStartDelayMs ?? 30_000,
      );
    }
    if (this.deps.shares) {
      this.jobs.push(
        new Cron(this.deps.shares.cron, { ...opts, name: "shares" }, () => this.runSharesJob()),
      );
    }
    const delay = this.deps.catchUpDelayMs ?? 60_000;
    if (this.deps.maxAgeHours > 0) {
      this.timer = set(() => void this.runCatchUp(), delay);
    }
    logger.info({ cron, verifyCron, maxAgeHours: this.deps.maxAgeHours }, "scheduler started");
  }

  /** Never throws: failures are logged and counted. */
  async runBackupJob(reason: string): Promise<void> {
    try {
      await this.deps.backup.create(reason);
    } catch (err) {
      this.fail("backup job failed", err);
    }
  }

  async runVerifyJob(): Promise<void> {
    try {
      const res = await this.deps.backup.verify();
      if (!res.ok) this.deps.logger.warn("scheduled backup verification failed");
    } catch (err) {
      this.fail("verify job failed", err);
    }
  }

  /** Never throws: a failure is logged and counted in sb_housekeeping_failures_total. */
  runHousekeepingJob(): void {
    if (!this.deps.housekeeping) return;
    try {
      const res = this.deps.housekeeping.run();
      this.deps.logger.info({ removed: res }, "housekeeping done");
    } catch (err) {
      this.deps.metrics.housekeepingFailures?.inc();
      this.deps.logger.error({ err: msg(err) }, "housekeeping job failed");
    }
  }

  /** Never throws: starting scans is cheap, they run as background jobs. */
  runScanJob(): void {
    if (!this.deps.scan) return;
    try {
      this.deps.scan.run();
    } catch (err) {
      this.deps.logger.error({ err: msg(err) }, "scheduled scan could not be started");
    }
  }

  /** Never throws: failures are logged and counted. */
  async runPodcastJob(pod: { run(): Promise<unknown> }): Promise<void> {
    if (this.stopped) return;
    try {
      await pod.run();
    } catch (err) {
      this.deps.metrics.backupFailures.inc({ kind: "podcasts" });
      this.deps.logger.error({ err: msg(err) }, "podcast pass failed");
    }
  }

  /** Never throws: a failure is logged and counted. */
  async runSharesJob(): Promise<void> {
    if (this.stopped || !this.deps.shares) return;
    try {
      const res = await this.deps.shares.run();
      this.deps.logger.info({ removed: res }, "share purge done");
    } catch (err) {
      this.deps.metrics.housekeepingFailures?.inc();
      this.deps.logger.error({ err: msg(err) }, "share purge failed");
    }
  }

  /** Run one backup if the newest one is older than maxAgeHours (or there is none). */
  async runCatchUp(): Promise<void> {
    if (this.stopped || this.deps.maxAgeHours <= 0) return;
    try {
      const newest = (await this.deps.backup.list())[0];
      const now = (this.deps.now ?? (() => new Date()))().getTime();
      const stale = !newest || now - newest.date.getTime() > this.deps.maxAgeHours * 3_600_000;
      if (!stale || this.stopped) return; // stop() may have run while we were listing
      this.deps.logger.info("newest backup is missing or stale; running catch-up backup");
      await this.runBackupJob("startup-catchup");
    } catch (err) {
      this.fail("startup catch-up failed", err);
    }
  }

  private fail(what: string, err: unknown): void {
    this.deps.metrics.backupFailures.inc({ kind: "scheduler" });
    this.deps.logger.error({ err: msg(err) }, what);
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.podcastTimer?.cancel();
    for (const j of this.jobs) j.stop();
    this.jobs = [];
  }
}
