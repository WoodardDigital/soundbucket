import type { S3Client } from "@aws-sdk/client-s3";
import { ObjectStore } from "./s3.js";
import type { Storage } from "./storage.js";

/**
 * One store per bucket. A bucket is a command parameter, not a client property, so every store of a
 * registry shares one `S3Client` (one connection pool, one metrics label). Libraries carry an optional
 * bucket (`null` = the media bucket), so anything that touches a library's objects asks the registry
 * for `forLibrary(lib)` instead of holding one store. `forLibrary` is the seam for other backends:
 * it dispatches on the library's storage (PHASE6-SPEC 6a.15); today every library is S3.
 */
export interface StoreRegistry<S = Storage> {
  readonly media: S;
  forBucket(name: string): S;
  forLibrary(lib: LibraryRef): S;
}

/** The fields of a library row that pick its storage. Callers with a bucket only may omit the rest. */
export interface LibraryRef {
  id?: string;
  bucket: string | null;
  storageType?: "s3" | "gdrive";
}

/** Wraps one store: every bucket name resolves to it (tests and single-bucket call sites). */
export function singleStoreRegistry<S>(store: S): StoreRegistry<S> {
  return { media: store, forBucket: () => store, forLibrary: () => store };
}

export class UnknownBucketError extends Error {
  constructor() {
    super("bucket is not one SoundBucket is configured to use");
    this.name = "UnknownBucketError";
  }
}

export interface S3RegistryOptions {
  client: S3Client;
  mediaBucket: string;
  readOnly: boolean;
  /** True for a bucket name stored on a library row or configured for user libraries. */
  isAllowedBucket: (name: string) => boolean;
}

export class S3StoreRegistry implements StoreRegistry<ObjectStore> {
  readonly media: ObjectStore;
  private readonly stores = new Map<string, ObjectStore>();

  constructor(private readonly o: S3RegistryOptions) {
    this.media = new ObjectStore(o.client, o.mediaBucket, o.readOnly);
    this.stores.set(o.mediaBucket, this.media);
  }

  forBucket(name: string): ObjectStore {
    const hit = this.stores.get(name);
    if (hit) return hit;
    if (!this.o.isAllowedBucket(name)) throw new UnknownBucketError();
    const store = new ObjectStore(this.o.client, name, this.o.readOnly);
    this.stores.set(name, store);
    return store;
  }

  forLibrary(lib: LibraryRef): ObjectStore {
    // A Drive library has no S3 objects: asking the S3 registry for one is a bug, never a fallback.
    if (lib.storageType === "gdrive") throw new Error("a Drive library has no S3 store");
    return lib.bucket === null ? this.media : this.forBucket(lib.bucket);
  }
}
