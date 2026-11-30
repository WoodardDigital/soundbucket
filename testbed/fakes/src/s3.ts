import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { S3Config } from "./config.ts";

/** Marks objects this process created, so a purge never touches anything else. */
export const FAKES_META = { sbfakes: "1" };

export interface Store {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Delete objects under `prefix` that carry the sbfakes marker. Returns the deleted keys. */
  purge(prefix: string): Promise<string[]>;
  destroy(): void;
}

export function createStore(cfg: S3Config): Store {
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
  return {
    async put(key, body, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: cfg.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          Metadata: FAKES_META,
        }),
      );
    },
    async purge(prefix) {
      const deleted: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: cfg.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        for (const o of page.Contents ?? []) {
          if (!o.Key) continue;
          const head = await client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: o.Key }));
          if (head.Metadata?.sbfakes !== "1") continue;
          await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: o.Key }));
          deleted.push(o.Key);
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return deleted;
    },
    destroy: () => client.destroy(),
  };
}
