/**
 * PHASE6-SPEC 6a.15: the storage interface. `ObjectStore` is the S3 adapter and must satisfy
 * `Storage` (checked by the compiler through the typed bindings below); the registries hand out
 * `Storage`; the capability flags describe S3 truthfully. No network: the S3 client is a stub that
 * records the commands it is asked to send.
 */
import type { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import {
  S3StoreRegistry,
  type StoreRegistry,
  singleStoreRegistry,
} from "../../src/storage/registry.js";
import { ObjectStore } from "../../src/storage/s3.js";
import {
  requirePresign,
  S3_CAPABILITIES,
  type Storage,
  type StorageCapabilities,
} from "../../src/storage/storage.js";

function stubClient(sent: { bucket: unknown }[] = []): S3Client {
  return {
    send: async (cmd: { input: { Bucket?: string } }) => {
      sent.push({ bucket: cmd.input.Bucket });
      return {};
    },
  } as unknown as S3Client;
}

describe("storage interface (6a.15)", () => {
  it("ObjectStore satisfies Storage at the type level and reports kind s3", () => {
    const store: Storage = new ObjectStore(stubClient(), "media", true);
    expect(store.kind).toBe("s3");
  });

  it("S3 capabilities describe presigned, ranged, quota-metered, non-moving storage", () => {
    const caps: StorageCapabilities = new ObjectStore(stubClient(), "media", true).capabilities;
    expect(caps).toBe(S3_CAPABILITIES);
    expect(caps.directUrl).toBe(true);
    expect(caps.rangeReads).toBe(true);
    expect(caps.serverSideMove).toBe(false);
    expect(caps.parallelParts).toBe(true);
    expect(caps.changeFeed).toBe(false);
    expect(caps.metersQuota).toBe(true);
    expect(caps.maxFileBytes).toBe(5 * 1024 ** 4);
  });

  it("healthCheck is a HEAD on the bucket", async () => {
    const sent: { bucket: unknown }[] = [];
    await new ObjectStore(stubClient(sent), "music-bucket", false).healthCheck();
    expect(sent).toEqual([{ bucket: "music-bucket" }]);
  });

  it("the S3 registry returns Storage for every library bucket", () => {
    const reg: StoreRegistry<Storage> = new S3StoreRegistry({
      client: stubClient(),
      mediaBucket: "media",
      readOnly: true,
      isAllowedBucket: (n) => n === "second",
    });
    const media = reg.forLibrary({ bucket: null });
    const second = reg.forLibrary({ bucket: "second" });
    expect(media.kind).toBe("s3");
    expect(second.kind).toBe("s3");
    expect((second as ObjectStore).bucket).toBe("second");
    expect(reg.forLibrary({ bucket: null })).toBe(media);
  });

  it("singleStoreRegistry types as Storage and returns the same store for any library", () => {
    const store = new ObjectStore(stubClient(), "media", true);
    const reg: StoreRegistry<Storage> = singleStoreRegistry<Storage>(store);
    expect(reg.forLibrary({ bucket: "anything" })).toBe(store);
    expect(reg.forBucket("anything")).toBe(store);
    expect(reg.media).toBe(store);
  });

  it("requirePresign returns a presign-capable store and throws when there is none", async () => {
    const store = new ObjectStore(stubClient(), "media", true);
    expect(requirePresign(store)).toBe(store);
    expect(() => requirePresign({} as Partial<ObjectStore>)).toThrow(
      /cannot hand out presigned URLs/,
    );
  });
});
