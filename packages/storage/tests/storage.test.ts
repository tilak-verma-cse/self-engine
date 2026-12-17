import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalFsStore, GDriveBlobStore, SupabaseBlobStore } from '../src/index.js';

describe('@self-engine/storage', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('LocalFsStore stores, deduplicates, reads, and deletes blobs', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'se-storage-'));
    tmpDirs.push(dir);
    const store = new LocalFsStore(dir);

    const meta1 = await store.put('hello self-engine', 'text/plain');
    const meta2 = await store.put('hello self-engine', 'text/plain');
    expect(meta1.ref).toBe(meta2.ref);
    expect(await store.exists(meta1.ref)).toBe(true);

    const content = (await store.get(meta1.ref)).toString('utf8');
    expect(content).toBe('hello self-engine');

    await store.delete(meta1.ref);
    expect(await store.exists(meta1.ref)).toBe(false);
  });

  it('GDriveBlobStore uploads, deduplicates by sha256, and downloads via mocked fetch', async () => {
    const files = new Map<string, { id: string; sha256: string; bytes: Buffer }>();
    let nextId = 1;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.includes('/drive/v3/files?q=') && method === 'GET') {
        const m = /value='([a-f0-9]{64})'/.exec(decodeURIComponent(url));
        const sha = m?.[1];
        const found = Array.from(files.values()).find((f) => f.sha256 === sha);
        return new Response(JSON.stringify({ files: found ? [{ id: found.id }] : [] }), { status: 200 });
      }

      if (url.includes('/upload/drive/v3/files') && method === 'POST') {
        const raw = Buffer.from(init?.body as Uint8Array);
        const text = raw.toString('utf8');
        const shaMatch = /"sha256":"([a-f0-9]{64})"/.exec(text);
        const sha = shaMatch![1];
        const marker = '\r\n\r\n';
        const firstEnd = raw.indexOf(marker);
        const secondStart = raw.indexOf(marker, firstEnd + marker.length) + marker.length;
        const lastBoundary = raw.lastIndexOf('\r\n--selfengine_');
        const payload = raw.subarray(secondStart, lastBoundary);
        const id = `gd-${nextId++}`;
        files.set(id, { id, sha256: sha, bytes: payload });
        return new Response(JSON.stringify({ id }), { status: 200 });
      }

      if (url.includes('alt=media') && method === 'GET') {
        const idMatch = /\/files\/([^?]+)/.exec(url);
        const entry = files.get(idMatch![1]);
        if (!entry) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(entry.bytes), { status: 200 });
      }

      return new Response('unexpected', { status: 500 });
    };

    const gdrive = new GDriveBlobStore({
      folderId: 'folder-123',
      getAccessToken: () => 'fake-token',
      fetchFn: mockFetch
    });

    const meta = await gdrive.put('drive payload', 'text/plain');
    expect(await gdrive.exists(meta.ref)).toBe(true);
    const fetched = (await gdrive.get(meta.ref)).toString('utf8');
    expect(fetched).toBe('drive payload');
  });

  it('SupabaseBlobStore uploads, downloads, and creates signed URLs with mocked client', async () => {
    const objects = new Map<string, Uint8Array>();
    const fakeClient = {
      storage: {
        from: () => ({
          upload: async (key: string, buf: Buffer) => {
            objects.set(key, new Uint8Array(buf));
            return { data: { path: key }, error: null };
          },
          download: async (key: string) => {
            const bytes = objects.get(key);
            if (!bytes) return { data: null, error: { message: 'not found' } };
            return { data: new Blob([bytes]), error: null };
          },
          list: async (_prefix: string, opts: { search: string }) => {
            const hit = Array.from(objects.keys()).some((k) => k.endsWith(opts.search));
            return { data: hit ? [{ name: opts.search }] : [], error: null };
          },
          remove: async (keys: string[]) => {
            for (const k of keys) objects.delete(k);
            return { data: [], error: null };
          },
          createSignedUrl: async (key: string, expires: number) => ({
            data: { signedUrl: `https://example.supabase.co/storage/v1/object/sign/${key}?expires=${expires}` },
            error: null
          })
        })
      }
    } as never;

    const supa = new SupabaseBlobStore({ client: fakeClient });
    const meta = await supa.put('supabase blob', 'text/plain');
    expect(await supa.exists(meta.ref)).toBe(true);
    expect((await supa.get(meta.ref)).toString('utf8')).toBe('supabase blob');
    const signed = await supa.getSignedDownloadUrl(meta.ref, 60);
    expect(signed).toContain('https://example.supabase.co');
  });
});
