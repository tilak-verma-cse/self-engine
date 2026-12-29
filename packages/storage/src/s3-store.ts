import { BlobMeta, BlobStore, computeSha256, normalizeBlobRef } from './blob-store.js';

export interface S3CommandLike {
  readonly input: Record<string, unknown>;
  readonly commandName: string;
}

export interface S3ClientLike {
  send(command: S3CommandLike): Promise<unknown>;
}

export interface S3BlobStoreOptions {
  client: S3ClientLike;
  bucket: string;
  prefix?: string;
}

function makeCommand(commandName: string, input: Record<string, unknown>): S3CommandLike {
  return { commandName, input };
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    throw new Error('Empty S3 response body');
  }
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');

  const streamLike = body as {
    transformToByteArray?: () => Promise<Uint8Array>;
    arrayBuffer?: () => Promise<ArrayBuffer>;
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | Buffer | string>;
  };

  if (typeof streamLike.transformToByteArray === 'function') {
    const bytes = await streamLike.transformToByteArray();
    return Buffer.from(bytes);
  }
  if (typeof streamLike.arrayBuffer === 'function') {
    const ab = await streamLike.arrayBuffer();
    return Buffer.from(ab);
  }
  if (typeof streamLike[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of streamLike as AsyncIterable<Uint8Array | Buffer | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Unsupported S3 response body type');
}

export class S3BlobStore implements BlobStore {
  readonly kind = 's3' as const;
  private readonly client: S3ClientLike;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(opts: S3BlobStoreOptions) {
    this.client = opts.client;
    this.bucket = opts.bucket;
    this.prefix = (opts.prefix ?? 'blobs').replace(/^\/+|\/+$/g, '');
  }

  private objectKey(ref: string): { norm: string; key: string } {
    const norm = normalizeBlobRef(ref);
    const hash = norm.slice('sha256:'.length);
    return { norm, key: this.prefix ? `${this.prefix}/${hash}` : hash };
  }

  async put(data: Buffer | string, contentType = 'application/octet-stream'): Promise<BlobMeta> {
    const { buf, sha256 } = computeSha256(data);
    const ref = `sha256:${sha256}`;
    const { key } = this.objectKey(ref);

    await this.client.send(
      makeCommand('PutObjectCommand', {
        Bucket: this.bucket,
        Key: key,
        Body: buf,
        ContentType: contentType
      })
    );

    return {
      ref,
      sha256,
      sizeBytes: buf.byteLength,
      contentType
    };
  }

  async get(ref: string): Promise<Buffer> {
    const { key } = this.objectKey(ref);
    const res = (await this.client.send(
      makeCommand('GetObjectCommand', {
        Bucket: this.bucket,
        Key: key
      })
    )) as { Body?: unknown } | undefined;

    if (!res || res.Body === undefined) {
      throw new Error(`S3BlobStore get failed: missing body for ${key}`);
    }
    return bodyToBuffer(res.Body);
  }

  async exists(ref: string): Promise<boolean> {
    const { key } = this.objectKey(ref);
    try {
      await this.client.send(
        makeCommand('HeadObjectCommand', {
          Bucket: this.bucket,
          Key: key
        })
      );
      return true;
    } catch (err) {
      const code =
        (err as { name?: string; $metadata?: { httpStatusCode?: number } })?.name ?? '';
      const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (code === 'NotFound' || code === 'NoSuchKey' || status === 404) {
        return false;
      }
      return false;
    }
  }

  async delete(ref: string): Promise<void> {
    const { key } = this.objectKey(ref);
    await this.client.send(
      makeCommand('DeleteObjectCommand', {
        Bucket: this.bucket,
        Key: key
      })
    );
  }

  async list(prefix = ''): Promise<string[]> {
    const cleanPrefix = prefix.replace(/^\/+/, '');
    const fullPrefix = cleanPrefix
      ? this.prefix
        ? `${this.prefix}/${cleanPrefix}`
        : cleanPrefix
      : this.prefix
        ? `${this.prefix}/`
        : '';

    const res = (await this.client.send(
      makeCommand('ListObjectsV2Command', {
        Bucket: this.bucket,
        Prefix: fullPrefix
      })
    )) as { Contents?: Array<{ Key?: string }> } | undefined;

    return (res?.Contents ?? [])
      .map((item) => item.Key)
      .filter((key): key is string => typeof key === 'string');
  }
}
