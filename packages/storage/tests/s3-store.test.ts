import { describe, expect, it } from 'vitest';
import { S3BlobStore, createBlobStore, type S3ClientLike, type S3CommandLike } from '../src/index.js';

function createMockS3Client(): S3ClientLike {
  const objects = new Map<string, { body: Buffer; contentType?: string }>();
  return {
    async send(command: S3CommandLike) {
      const key = String(command.input.Key ?? '');
      const bucket = String(command.input.Bucket ?? '');
      const full = `${bucket}/${key}`;

      switch (command.commandName) {
        case 'PutObjectCommand':
          objects.set(full, {
            body: Buffer.from(command.input.Body as Buffer),
            contentType: command.input.ContentType as string | undefined
          });
          return {};
        case 'GetObjectCommand': {
          const entry = objects.get(full);
          if (!entry) {
            const err = new Error('NoSuchKey') as Error & { name: string };
            err.name = 'NoSuchKey';
            throw err;
          }
          return {
            Body: {
              async transformToByteArray() {
                return new Uint8Array(entry.body);
              }
            }
          };
        }
        case 'HeadObjectCommand': {
          if (!objects.has(full)) {
            const err = new Error('NotFound') as Error & { name: string };
            err.name = 'NotFound';
            throw err;
          }
          return {};
        }
        case 'DeleteObjectCommand':
          objects.delete(full);
          return {};
        case 'ListObjectsV2Command': {
          const prefix = `${bucket}/${String(command.input.Prefix ?? '')}`;
          const Contents = [...objects.keys()]
            .filter((k) => k.startsWith(prefix))
            .map((k) => ({ Key: k.slice(bucket.length + 1) }));
          return { Contents };
        }
        default:
          throw new Error(`Unhandled mock S3 command: ${command.commandName}`);
      }
    }
  };
}

describe('S3BlobStore', () => {
  it('supports put, get, exists, list, and delete via S3ClientLike', async () => {
    const client = createMockS3Client();
    const store = createBlobStore({
      kind: 's3',
      client,
      bucket: 'self-engine-blobs',
      prefix: 'blobs'
    }) as S3BlobStore;

    expect(store.kind).toBe('s3');

    const meta = await store.put('hello aws s3', 'text/plain');
    expect(meta.ref).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(meta.contentType).toBe('text/plain');
    expect(await store.exists(meta.ref)).toBe(true);

    const data = await store.get(meta.ref);
    expect(data.toString('utf8')).toBe('hello aws s3');

    const keys = await store.list();
    expect(keys).toEqual([`blobs/${meta.sha256}`]);
    const filtered = await store.list(meta.sha256.slice(0, 6));
    expect(filtered).toEqual([`blobs/${meta.sha256}`]);

    await store.delete(meta.ref);
    expect(await store.exists(meta.ref)).toBe(false);
    await expect(store.get(meta.ref)).rejects.toThrow();
  });
});
