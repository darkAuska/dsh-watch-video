import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cachedComponent, downloadAsset } from '../dist/windows-runtime.js';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('verifies bytes before publication, reports progress and reuses the download', async t => {
  const dir = await tempDir(t);
  const data = Buffer.from('verified executable fixture');
  const asset = { name: 'file', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), url: 'https://example.test/tool' };
  const fakeFetch = t.mock.method(globalThis, 'fetch', async () => new Response(data));
  const progress = [];
  const report = (_label, percent) => progress.push(percent);
  const { signal } = new AbortController();
  const get = value => cachedComponent(dir, 'tool', signal, report, stage => downloadAsset(value, stage, signal, report));
  await assert.rejects(get({ ...asset, sha256: '0'.repeat(64) }), /integrity/);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(get({ ...asset, bytes: 1 }), /size/);
  assert.deepEqual(await readdir(dir), []);
  const [a, b] = await Promise.all([get(asset), get(asset)]);
  assert.equal(a, b);
  assert.equal(await get(asset), a);
  assert.deepEqual(await readFile(path.join(a, 'file')), data);
  assert.equal(fakeFetch.mock.callCount(), 3);
  assert.ok(progress.includes(0) && progress.includes(100));
});

test('cancelling installation releases the cache for a waiting job', async t => {
  const dir = await tempDir(t);
  const owner = new AbortController();
  const waiter = new AbortController();
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const first = cachedComponent(dir, 'tool', owner.signal, () => {}, async stage => {
    await writeFile(path.join(stage, 'partial'), '');
    entered();
    await new Promise((_, reject) => owner.signal.addEventListener('abort', () => reject(owner.signal.reason), { once: true }));
  });
  await ready;
  const second = cachedComponent(dir, 'tool', waiter.signal, () => {}, stage => writeFile(path.join(stage, 'ready'), 'yes'));
  owner.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.deepEqual(await readdir(await second), ['ready']);
  assert.deepEqual(await readdir(dir), ['tool']);
});
