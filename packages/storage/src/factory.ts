import type { SupabaseClient } from '@supabase/supabase-js';
import type { BlobStore } from './blob-store.js';
import { LocalFsStore } from './local-fs-store.js';
import { SupabaseBlobStore } from './supabase-blob-store.js';
import { GDriveBlobStore } from './gdrive-blob-store.js';
import { S3BlobStore, type S3ClientLike } from './s3-store.js';

export type BlobStoreConfig =
  | { kind: 'local'; rootDir: string }
  | { kind: 'supabase'; client: SupabaseClient; bucket?: string }
  | { kind: 'gdrive'; folderId: string; getAccessToken: () => Promise<string> | string }
  | { kind: 's3'; client: S3ClientLike; bucket: string; prefix?: string };

export function createBlobStore(config: BlobStoreConfig): BlobStore {
  switch (config.kind) {
    case 'local':
      return new LocalFsStore(config.rootDir);
    case 'supabase':
      return new SupabaseBlobStore({ client: config.client, bucket: config.bucket });
    case 'gdrive':
      return new GDriveBlobStore({
        folderId: config.folderId,
        getAccessToken: config.getAccessToken
      });
    case 's3':
      return new S3BlobStore({
        client: config.client,
        bucket: config.bucket,
        prefix: config.prefix
      });
  }
}
