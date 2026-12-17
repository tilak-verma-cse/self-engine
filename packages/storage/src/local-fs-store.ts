import { mkdir, readFile, writeFile, access, unlink, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BlobMeta, BlobStore, computeSha256, normalizeBlobRef } from './blob-store.js';

export class LocalFsStore implements BlobStore {
  readonly kind = 'local' as const;
  private readonly blobsDir: string;

  constructor(rootDir: string) {
    this.blobsDir = path.join(path.resolve(rootDir), 'blobs');
  }

  private pathsFor(ref: string): { dir: string; dataPath: string; metaPath: string; ref: string } {
    const norm = normalizeBlobRef(ref);
    const hash = norm.slice('sha256:'.length);
    const dir = path.join(this.blobsDir, hash.slice(0, 2));
    return {
      ref: norm,
      dir,
      dataPath: path.join(dir, hash),
      metaPath: path.join(dir, `${hash}.meta.json`)
    };
  }

  async put(data: Buffer | string, contentType = 'application/octet-stream'): Promise<BlobMeta> {
    const { buf, sha256 } = computeSha256(data);
    const ref = `sha256:${sha256}`;
    const { dir, dataPath, metaPath } = this.pathsFor(ref);
    await mkdir(dir, { recursive: true });

    const meta: BlobMeta = {
      ref,
      sha256,
      sizeBytes: buf.byteLength,
      contentType
    };

    // Atomic write via temp file + rename to prevent partial reads under concurrency
    const tmpData = path.join(dir, `.tmp-${randomUUID()}`);
    await writeFile(tmpData, buf);
    await rename(tmpData, dataPath);

    const tmpMeta = path.join(dir, `.tmp-meta-${randomUUID()}`);
    await writeFile(tmpMeta, JSON.stringify(meta), 'utf8');
    await rename(tmpMeta, metaPath);

    return meta;
  }

  async get(ref: string): Promise<Buffer> {
    const { dataPath } = this.pathsFor(ref);
    return readFile(dataPath);
  }

  async exists(ref: string): Promise<boolean> {
    try {
      const { dataPath } = this.pathsFor(ref);
      await access(dataPath);
      return true;
    } catch {
      return false;
    }
  }

  async delete(ref: string): Promise<void> {
    const { dataPath, metaPath } = this.pathsFor(ref);
    await unlink(dataPath).catch(() => undefined);
    await unlink(metaPath).catch(() => undefined);
  }
}
