import type { LibrariesService } from "../auth/libraries.js";
import type { StoreRegistry } from "../storage/registry.js";
import type { BuilderDeps } from "./builder.js";

/**
 * The store a library's clip sources are read from: the registry's store for that library (an S3
 * bucket, or the Google Drive reader for a Drive library, podcast libraries included), exactly as the
 * stream and download routes pick it.
 */
export function shareStoreFor(
  libraries: Pick<LibrariesService, "get">,
  registry: StoreRegistry<unknown>,
): BuilderDeps["storeFor"] {
  return (libraryId) => {
    const lib = libraries.get(libraryId);
    return registry.forLibrary({
      id: libraryId,
      bucket: lib?.bucket ?? null,
      storageType: lib?.storageType ?? "s3",
    }) as ReturnType<BuilderDeps["storeFor"]>;
  };
}
