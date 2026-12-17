import { BlobMeta, BlobStore, computeSha256, normalizeBlobRef } from './blob-store.js';

export interface GDriveBlobStoreOptions {
  folderId: string;
  getAccessToken: () => Promise<string> | string;
  fetchFn?: typeof fetch;
}

interface DriveListResponse {
  files?: Array<{ id: string; name?: string; size?: string }>;
}

export class GDriveBlobStore implements BlobStore {
  readonly kind = 'gdrive' as const;
  private readonly folderId: string;
  private readonly getAccessToken: () => Promise<string> | string;
  private readonly fetchFn: typeof fetch;
  private readonly idCache = new Map<string, string>();

  constructor(opts: GDriveBlobStoreOptions) {
    this.folderId = opts.folderId;
    this.getAccessToken = opts.getAccessToken;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async findFileIdBySha(sha256: string, token: string): Promise<string | null> {
    const cached = this.idCache.get(sha256);
    if (cached) return cached;

    const q = `'${this.folderId}' in parents and trashed = false and appProperties has { key='sha256' and value='${sha256}' }`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,size)&pageSize=1`;
    const res = await this.fetchFn(url, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      throw new Error(`Google Drive search failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as DriveListResponse;
    const id = json.files?.[0]?.id ?? null;
    if (id) this.idCache.set(sha256, id);
    return id;
  }

  async put(data: Buffer | string, contentType = 'application/octet-stream'): Promise<BlobMeta> {
    const { buf, sha256 } = computeSha256(data);
    const ref = `sha256:${sha256}`;
    const token = await this.getAccessToken();

    const existingId = await this.findFileIdBySha(sha256, token);
    if (existingId) {
      return { ref, sha256, sizeBytes: buf.byteLength, contentType };
    }

    const boundary = `selfengine_${sha256.slice(0, 16)}`;
    const metadata = JSON.stringify({
      name: `blob-${sha256}.bin`,
      parents: [this.folderId],
      appProperties: { sha256 }
    });

    const part1 = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
      'utf8'
    );
    const part2 = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    const body = Buffer.concat([part1, buf, part2]);

    const res = await this.fetchFn(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body
      }
    );

    if (!res.ok) {
      throw new Error(`Google Drive upload failed (${res.status}): ${await res.text()}`);
    }

    const created = (await res.json()) as { id: string };
    this.idCache.set(sha256, created.id);
    return { ref, sha256, sizeBytes: buf.byteLength, contentType };
  }

  async get(ref: string): Promise<Buffer> {
    const norm = normalizeBlobRef(ref);
    const sha256 = norm.slice('sha256:'.length);
    const token = await this.getAccessToken();
    const fileId = await this.findFileIdBySha(sha256, token);
    if (!fileId) {
      throw new Error(`Google Drive blob not found: ${norm}`);
    }

    const res = await this.fetchFn(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      throw new Error(`Google Drive download failed (${res.status}): ${await res.text()}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async exists(ref: string): Promise<boolean> {
    const norm = normalizeBlobRef(ref);
    const sha256 = norm.slice('sha256:'.length);
    const token = await this.getAccessToken();
    const id = await this.findFileIdBySha(sha256, token);
    return id !== null;
  }

  async delete(ref: string): Promise<void> {
    const norm = normalizeBlobRef(ref);
    const sha256 = norm.slice('sha256:'.length);
    const token = await this.getAccessToken();
    const fileId = await this.findFileIdBySha(sha256, token);
    if (!fileId) return;

    const res = await this.fetchFn(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok && res.status !== 404) {
      throw new Error(`Google Drive delete failed (${res.status}): ${await res.text()}`);
    }
    this.idCache.delete(sha256);
  }
}
