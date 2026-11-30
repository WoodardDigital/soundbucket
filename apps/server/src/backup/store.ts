import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ObjectStore } from "../storage/s3.js";
import { parseBackupName } from "./names.js";

export type BackupMetadata = Record<string, string>;

export interface BackupEntry {
  name: string;
  date: Date;
  size: number;
}

export interface BackupHead {
  size: number;
  /** Lowercase keys. */
  metadata: BackupMetadata;
}

export interface BackupStore {
  readonly description: string;
  /** Only names that parse as backups, newest first. */
  list(): Promise<BackupEntry[]>;
  put(name: string, file: string, metadata: BackupMetadata): Promise<void>;
  head(name: string): Promise<BackupHead | null>;
  download(name: string, dest: string): Promise<void>;
  delete(name: string): Promise<void>;
}

function sortNewestFirst(entries: BackupEntry[]): BackupEntry[] {
  return entries.sort((a, b) => b.date.getTime() - a.date.getTime());
}

export class S3BackupStore implements BackupStore {
  readonly description: string;

  constructor(
    private readonly objects: ObjectStore,
    private readonly prefix: string,
  ) {
    this.description = `s3://${objects.bucket}/${prefix}`;
  }

  private key(name: string): string {
    return `${this.prefix}${name}`;
  }

  async list(): Promise<BackupEntry[]> {
    const out: BackupEntry[] = [];
    for await (const o of this.objects.list(this.prefix)) {
      const name = o.key.slice(this.prefix.length);
      const date = parseBackupName(name);
      if (date) out.push({ name, date, size: o.size });
    }
    return sortNewestFirst(out);
  }

  async put(name: string, file: string, metadata: BackupMetadata): Promise<void> {
    await this.objects.upload(this.key(name), file, {
      metadata,
      contentType: "application/zstd",
    });
  }

  async head(name: string): Promise<BackupHead | null> {
    const res = await this.objects.head(this.key(name));
    return res ? { size: res.size, metadata: res.metadata } : null;
  }

  async download(name: string, dest: string): Promise<void> {
    await this.objects.downloadTo(this.key(name), dest);
  }

  async delete(name: string): Promise<void> {
    await this.objects.delete(this.key(name));
  }
}

async function writeFileAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.part`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export class LocalBackupStore implements BackupStore {
  readonly description: string;

  constructor(private readonly dir: string) {
    this.description = `local:${dir}`;
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private sidecar(name: string): string {
    return `${this.path(name)}.json`;
  }

  async list(): Promise<BackupEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: BackupEntry[] = [];
    for (const name of names) {
      const date = parseBackupName(name);
      if (!date) continue;
      const st = await stat(this.path(name)).catch(() => null);
      if (st?.isFile()) out.push({ name, date, size: st.size });
    }
    return sortNewestFirst(out);
  }

  async put(name: string, file: string, metadata: BackupMetadata): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const part = `${this.path(name)}.part`;
    try {
      await copyFile(file, part);
      await writeFileAtomic(this.sidecar(name), JSON.stringify({ metadata }));
      await rename(part, this.path(name));
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
  }

  async head(name: string): Promise<BackupHead | null> {
    const st = await stat(this.path(name)).catch(() => null);
    if (!st?.isFile()) return null;
    let metadata: BackupMetadata = {};
    try {
      const parsed = JSON.parse(await readFile(this.sidecar(name), "utf8")) as {
        metadata?: BackupMetadata;
      };
      metadata = parsed.metadata ?? {};
    } catch {
      // Missing or unreadable sidecar: no metadata, verification will flag it.
    }
    return { size: st.size, metadata };
  }

  async download(name: string, dest: string): Promise<void> {
    await mkdir(dirname(dest), { recursive: true });
    const part = `${dest}.part`;
    try {
      await copyFile(this.path(name), part);
      await rename(part, dest);
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
  }

  async delete(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
    await rm(this.sidecar(name), { force: true });
  }
}
