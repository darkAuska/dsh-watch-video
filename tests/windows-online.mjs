// Run explicitly on Windows x64. Uses a private cache and downloads the real large-v3 model.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { downloadAsset, windowsRuntime } from '../dist/windows-runtime.js';
import { understand, run } from '../dist/index.js';

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-online-'));
const signal = AbortSignal.timeout(50 * 60 * 1000);
const config = { outputDir: path.join(root, 'jobs'), device: 'cpu' };
try {
  process.env.LOCALAPPDATA = root;
  process.env.PATH = path.join(process.env.SystemRoot, 'System32');
  const runtime = windowsRuntime(signal, (msg, pct) => { if (pct === 0 || pct === null) console.log(msg); }, run);
  const yt = await runtime.ytDlp();
  assert.equal((await run(yt, ['--version'], root, { signal })).ok, true);
  const filePath = await downloadAsset({
    name: 'jfk.flac', bytes: 1152693, sha256: '63a4b1e4c1dc655ac70961ffbf518acd249df237e5a0152faae9a4a836949715',
    url: 'https://raw.githubusercontent.com/openai/whisper/6e3be77e1a105e59086e3e21ff5f609fd6fa89a5/tests/jfk.flac',
  }, root, signal, () => {});
  const sidecar = path.join(root, 'jfk.srt');
  await writeFile(sidecar, '1\n00:00:00,000 --> 00:00:01,000\nsubtitle check\n');
  const subs = await understand({ filePath }, config);
  assert.equal(await readFile(subs.transcriptPath, 'utf8'), 'subtitle check');
  await rm(sidecar);
  const speech = await understand({ filePath }, config);
  assert.equal(speech.method, 'whisper');
  assert.match(await readFile(speech.transcriptPath, 'utf8'), /country/i);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
