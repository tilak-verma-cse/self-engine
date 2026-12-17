import type { SupabaseClient } from '@supabase/supabase-js';
import { BlobMeta, BlobStore, computeSha256, normalizeBlobRef } from './blob-store.js';

export interface SupabaseBlobStoreOptions {
  client: SupabaseClient;
  bucket?: string;
}

export class SupabaseBlobStore implements BlobStore {
  readonly kind = 'supabase' as const;
  private readonly client: SupabaseClient;
  private readonly bucket: string;

  constructor(opts: SupabaseBlobStoreOptions) {
    this.client = opts.client;
    this.bucket = opts.bucket ?? 'self-engine-blobs';
  }

  private objectKey(ref: string): { norm: string; key: string } {
    const norm = normalizeBlobRef(ref);
    const hash = norm.slice('sha256:'.length);
    return { norm, key: `blobs/${hash}` };
  }

  async put(data: Buffer | string, contentType = 'application/octet-stream'): Promise<BlobMeta> {
    const { buf, sha256 } = computeSha256(data);
    const ref = `sha256:${sha256}`;
    const { key } = this.objectKey(ref);

    const { error } = await this.client.storage.from(this.bucket).upload(key, buf, {
      contentType,
      upsert: true
    });
    if (error) {
      throw new Error(`SupabaseBlobStore put failed: ${error.message}`);
    }

    return {
      ref,
      sha256,
      sizeBytes: buf.byteLength,
      contentType
    };
  }

  async get(ref: string): Promise<Buffer> {
    const { key } = this.objectKey(ref);
    const { data, error } = await this.client.storage.from(this.bucket).download(key);
    if (error || !data) {
      throw new Error(`SupabaseBlobStore get failed: ${error?.message ?? 'empty response'}`);
    }
    const ab = await data.arrayBuffer();
    return Buffer.from(ab);
  }

  async exists(ref: string): Promise<boolean> {
    const { key } = this.objectKey(ref);
    const hash = key.slice('blobs/'.length);
    const { data, error } = await this.client.storage.from(this.bucket).list('blobs', {
      search: hash,
      limit: 1
    });
    if (error) return false;
    return (data ?? []).some((item) => item.name === hash);
  }

  async delete(ref: string): Promise<void> {
    const { key } = this.objectKey(ref);
    const { error } = await this.client.storage.from(this.bucket).remove([key]);
    if (error) {
      throw new Error(`SupabaseBlobStore delete failed: ${error.message}`);
    }
  }

  async getSignedDownloadUrl(ref: string, expiresSec = 300): Promise<string> {
    const { key } = this.objectKey(ref);
    const { data, error } = await this.client.storage.from(this.bucket).createSignedUrl(key, expiresSec);
    if (error || !data?.signedUrl) {
      throw new Error(`SupabaseBlobStore createSignedUrl failed: ${error?.message ?? 'missing url'}`);
    }
    return data.signedUrl;
  }
}
