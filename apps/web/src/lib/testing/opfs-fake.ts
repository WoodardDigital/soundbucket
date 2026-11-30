/** In-memory OPFS fake (FileSystem*Handle-shaped) for tests. */
import type { DirHandleLike, FileHandleLike, WritableLike } from "../offline/opfs";

export class FakeFile implements FileHandleLike {
  data = new Uint8Array(0);
  /** Throw QuotaExceededError once this many bytes have been written in total. */
  constructor(
    private readonly owner: FakeDir,
    public name: string,
    private readonly quota: { left: number },
  ) {}

  async getFile(): Promise<File> {
    return new File([this.data as BlobPart], this.name);
  }

  async createWritable(opts?: { keepExistingData?: boolean }): Promise<WritableLike> {
    let buf = opts?.keepExistingData ? new Uint8Array(this.data) : new Uint8Array(0);
    let pos = 0;
    const self = this;
    return {
      async write(chunk) {
        let bytes: Uint8Array;
        if (chunk instanceof Blob) bytes = new Uint8Array(await chunk.arrayBuffer());
        else if (ArrayBuffer.isView(chunk))
          bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        else bytes = new Uint8Array(chunk as ArrayBuffer);
        if (self.quota.left < bytes.length) {
          const e = new Error("quota");
          e.name = "QuotaExceededError";
          throw e;
        }
        self.quota.left -= bytes.length;
        const end = pos + bytes.length;
        if (end > buf.length) {
          const next = new Uint8Array(end);
          next.set(buf);
          buf = next;
        }
        buf.set(bytes, pos);
        pos = end;
      },
      async seek(p) {
        pos = p;
      },
      async close() {
        self.data = buf;
      },
    };
  }

  async move(name: string): Promise<void> {
    this.owner.files.delete(this.name);
    this.name = name;
    this.owner.files.set(name, this);
  }
}

export class FakeDir implements DirHandleLike {
  dirs = new Map<string, FakeDir>();
  files = new Map<string, FakeFile>();
  constructor(readonly quota: { left: number } = { left: Number.POSITIVE_INFINITY }) {}

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandleLike> {
    let d = this.dirs.get(name);
    if (!d) {
      if (!opts?.create) throw new DOMException("not found", "NotFoundError");
      d = new FakeDir(this.quota);
      this.dirs.set(name, d);
    }
    return d;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandleLike> {
    let f = this.files.get(name);
    if (!f) {
      if (!opts?.create) throw new DOMException("not found", "NotFoundError");
      f = new FakeFile(this, name, this.quota);
      this.files.set(name, f);
    }
    return f;
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) {
      throw new DOMException("not found", "NotFoundError");
    }
  }

  async *keys(): AsyncIterable<string> {
    yield* this.files.keys();
    yield* this.dirs.keys();
  }

  /** Test helper: read a file's bytes by path "books/<item>/<file>". */
  read(path: string): Uint8Array | null {
    const parts = path.split("/");
    // biome-ignore lint/style/noNonNullAssertion: parts is non-empty
    const last = parts.pop()!;
    let d: FakeDir | undefined = this;
    for (const p of parts) d = d?.dirs.get(p);
    return d?.files.get(last)?.data ?? null;
  }
  list(path: string): string[] {
    let d: FakeDir | undefined = this;
    for (const p of path.split("/").filter(Boolean)) d = d?.dirs.get(p);
    return d ? [...d.files.keys()].sort() : [];
  }
}

export function bytes(n: number, seed = 1): Uint8Array {
  const a = new Uint8Array(n);
  for (let i = 0; i < n; i++) a[i] = (i * 31 + seed) & 255;
  return a;
}

export function streamOf(data: Uint8Array, chunk = 1000): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream({
    pull(c) {
      if (off >= data.length) return c.close();
      c.enqueue(data.slice(off, off + chunk));
      off += chunk;
    },
  });
}

/** A Response with a streaming body (and optional range semantics handled by the caller). */
export function bodyResponse(data: Uint8Array, init: ResponseInit = {}): Response {
  return new Response(streamOf(data) as unknown as BodyInit, init);
}
