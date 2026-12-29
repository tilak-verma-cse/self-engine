import { createHash } from 'node:crypto';

export interface BlobMeta {
  ref: string;
  sha256: string;
  sizeBytes: number;
  contentType: string;
}

export interface BlobStore {
  readonly kind: 'local' | 'supabase' | 'gdrive' | 's3';
  put(data: Buffer | string, contentType?: string): Promise<BlobMeta>;
  get(ref: string): Promise<Buffer>;
  exists(ref: string): Promise<boolean>;
  delete(ref: string): Promise<void>;
  getSignedDownloadUrl?(ref: string, expiresSec?: number): Promise<string>;
}

export function computeSha256(data: Buffer | string): { buf: Buffer; sha256: string } {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { buf, sha256 };
}

export function normalizeBlobRef(ref: string): string {
  const cleaned = ref.replace(/^sha256:/, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleaned)) {
    throw new Error(`Invalid blob ref: ${ref}`);
  }
  return `sha256:${cleaned}`;
}
