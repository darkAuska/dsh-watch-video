import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../dist/index.js';

const url = 'https://example.test/clip';
const yt = path.resolve('tests/fake-ytdlp.mjs');

async function mount(t, flags = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'watch-host-'));
  const ctx = new Context();
  const tools = new Map();
  ctx.provide('tools', { register: tool => tools.set(tool.name, tool) });
  const fiber = ctx.plugin(plugin, {
    outputDir: dir, autoInstallDependencies: false, timeoutMs: 10000,
    ytDlpPath: process.execPath, ytDlpPrefixArgs: [yt, ...flags],
    pythonPath: process.execPath, transcribeScript: path.resolve('tests/fake-transcribe.mjs'),
  });
  await fiber;
  let disposed = false;
  async function unload() {
    if (!disposed) {
      disposed = true;
      await fiber.dispose();
    }
  }
  t.after(async () => {
    await unload();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  assert.equal(tools.size, 8);
  function start(signal) {
    return tools.get('dsh_watch_video').execute({ url }, { signal, agent: { id: 'test' } });
  }
  return { dir, start, unload };
}

async function waitFor(read) {
  const deadline = Date.now() + 5000;
  do {
    const value = await read();
    if (value) return value;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the child process or queue');
}

async function checkCleanup(dir, id, reason) {
  assert.equal(plugin.getActiveJobIds().includes(id), false);
  assert.equal(plugin.getJobStatus(id).status, 'cancelled');
  const folder = path.join(dir, id);
  assert.deepEqual(await readdir(folder), ['metadata.json']);
  const meta = JSON.parse(await readFile(path.join(folder, 'metadata.json'), 'utf8'));
  assert.equal(meta.status, 'cancelled');
  assert.match(meta.cancelReason, reason);
}

test('a pre-cancelled tool call creates no job and a later call succeeds', async t => {
  const app = await mount(t);
  await assert.rejects(app.start(AbortSignal.abort()), /cancelled/);
  assert.deepEqual(await readdir(app.dir), []);
  const controller = new AbortController();
  const result = await app.start(controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  assert.equal(plugin.getJobStatus(result.jobId).status, 'completed');
});

test('DSH Stop terminates an active subtitle process and cleans its files', async t => {
  const app = await mount(t, ['--hold-subs']);
  const controller = new AbortController();
  const outcome = assert.rejects(app.start(controller.signal), /cancelled/);
  const id = await waitFor(async () => (await readdir(app.dir))[0]);
  const pid = await waitFor(async () => Number(await readFile(path.join(app.dir, id, 'source.pid'), 'utf8').catch(() => '')));
  controller.abort(new Error('private host details'));
  await outcome;
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await checkCleanup(app.dir, id, /DSH/);
});

test('DSH Stop cancels a queued call and an active transcription, freeing the slot', async t => {
  const app = await mount(t, ['--fail-subs']);
  const control = path.join(app.dir, 'fake-transcribe-control.json');
  const events = path.join(app.dir, 'fake-transcribe-events.log');
  await writeFile(control, JSON.stringify({ delayMs: 8000 }));
  const first = new AbortController(), second = new AbortController();
  const active = assert.rejects(app.start(first.signal), /cancelled/);
  const id = await waitFor(async () => (await readFile(events, 'utf8').catch(() => '')).match(/^start (.+)/)?.[1]);
  const waiting = assert.rejects(app.start(second.signal), /cancelled/);
  const queued = await waitFor(() => plugin.listJobs().find(j => j.jobId !== id && j.status === 'running' && j.phase === 'transcribing'));
  second.abort();
  await waiting;
  await checkCleanup(app.dir, queued.jobId, /DSH/);
  assert.equal(plugin.getJobStatus(id).status, 'running');
  first.abort();
  await active;
  await checkCleanup(app.dir, id, /DSH/);
  assert.equal((await readFile(events, 'utf8')).trim(), 'start ' + id);
  await rm(control);
  assert.equal((await app.start(new AbortController().signal)).method, 'whisper');
});

test('unloading a Cordis instance waits for its jobs only', async t => {
  const a = await mount(t, ['--hold-subs']), b = await mount(t, ['--hold-subs']);
  const other = new AbortController();
  const one = assert.rejects(a.start(new AbortController().signal), /cancelled/);
  const two = assert.rejects(b.start(other.signal), /cancelled/);
  const [first, second] = await Promise.all([a, b].map(app => waitFor(async () => (await readdir(app.dir))[0])));
  await a.unload();
  await checkCleanup(a.dir, first, /unload/);
  assert.equal(plugin.getJobStatus(second).status, 'running');
  other.abort();
  await Promise.all([one, two]);
  await checkCleanup(b.dir, second, /DSH/);
});
