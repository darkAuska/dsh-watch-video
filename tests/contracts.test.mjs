import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { apply, cancelToolDefinition, cleanupArtifacts, getJobStatus, listJobs, readTranscript, understand, validateResourceConfig, validateTranscript } from '../dist/index.js';

test('the market and tool peer ranges both include the SDK used to build the plugin', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const sdk = '@deepseek-ai/dsh-tools';
  assert.equal(pkg.peerDependencies[sdk], pkg.engines.dsh);
  assert.ok(pkg.engines.dsh.split(/\s*\|\|\s*/).includes(pkg.devDependencies[sdk]));
});

test('registers strict video job tool contracts', async () => {
  const cancel = cancelToolDefinition;
  assert.equal(cancel.name, 'dsh_watch_video_cancel'); assert.deepEqual(Object.keys(cancel.parameters), ['jobId']);
  assert.equal(cancel.parameters.jobId.required, true);
  assert.equal(cancel.output.schema.additionalProperties, false);
  assert.ok(Object.values(cancel.output.schema.properties).every((property) => property.required === true));
  assert.doesNotThrow(() => defineTool(cancel));
  assert.throws(() => cancel.execute({ jobId: '00000000-0000-4000-8000-000000000000', extra: true }), /only allow jobId/);
  const registered = []; assert.doesNotThrow(() => apply({ tools: { register: (tool) => registered.push(tool) } }, {}));
  assert.deepEqual(registered.map((tool) => tool.name), ['dsh_watch_video', 'dsh_watch_video_cancel', 'dsh_watch_video_status', 'dsh_watch_video_list', 'dsh_watch_video_read_transcript', 'dsh_watch_video_check_summary_coverage', 'dsh_watch_video_save_summary', 'dsh_watch_video_check_requirements']);
  const status = registered.find((tool) => tool.name === 'dsh_watch_video_status');
  assert.deepEqual(Object.keys(status.parameters.properties), ['jobId']);
  assert.deepEqual(status.parameters.required, ['jobId']);
  assert.equal(status.output.schema.additionalProperties, false);
  assert.deepEqual(Object.keys(status.output.schema.properties), ['jobId', 'status', 'phase', 'createdAt', 'updatedAt', 'method', 'progress', 'message', 'found']);
  await assert.rejects(() => status.execute({ jobId: 'x', extra: true }), /only allow jobId/);
  const list = registered.find((tool) => tool.name === 'dsh_watch_video_list');
  assert.deepEqual(Object.keys(list.parameters.properties), []);
  await assert.rejects(() => list.execute({ extra: true }), /must be empty/);
});

test('hardware check distinguishes local readiness without creating a job or exposing paths', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-requirements-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputDir = path.join(dir, 'new', 'jobs');
  const fakeProbe = path.join(dir, 'fake-whisper-probe.mjs');
  await writeFile(fakeProbe, 'console.log(JSON.stringify({ whisperAvailable: true, cudaDevices: 0, modelCached: false, cacheFreeMiB: 7200 }));\n');
  const tools = new Map();
  apply({ tools: { register: (tool) => tools.set(tool.name, tool) } }, {
    outputDir, autoInstallDependencies: false,
    ytDlpPath: path.join(dir, 'missing-yt-dlp'), ffmpegPath: path.join(dir, 'missing-ffmpeg'), ffprobePath: path.join(dir, 'missing-ffprobe'),
    pythonPath: process.execPath, pythonPrefixArgs: [fakeProbe], device: 'cpu', timeoutMs: 3_600_000,
  });
  const check = tools.get('dsh_watch_video_check_requirements');
  const result = await check.execute({}, { signal: new AbortController().signal });
  assert.ok(result.cpuThreads > 0 && result.ramTotalMiB > 0);
  assert.ok(Number.isInteger(result.outputFreeMiB));
  assert.deepEqual(result.mediaTools, { ytDlp: 'missing', ffmpeg: 'missing', ffprobe: 'missing' });
  assert.equal(result.transcriptionRuntime, 'available');
  assert.equal(result.configuredDevice, 'cpu');
  assert.equal(result.cudaDevices, 0);
  assert.equal(result.modelCached, false);
  assert.ok(result.modelDownloadMiB > 0);
  assert.equal(result.cacheFreeMiB, 7200);
  assert.equal(result.timeoutMs, 3_600_000);
  assert.equal(JSON.stringify(result).includes('fake-whisper-probe'), false);
  await assert.rejects(access(outputDir), { code: 'ENOENT' });
});

test('summary review recovers a missing middle section and requires verified coverage', async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-summary-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const jobId = randomUUID();
  const jobDir = path.join(outputDir, jobId);
  const transcriptPath = path.join(jobDir, 'transcript.txt');
  const transcript = '甲'.repeat(5999) + '🎓' + '中段内容'.repeat(1700) + '\n最后的结论';
  await mkdir(jobDir);
  await writeFile(transcriptPath, transcript);
  await writeFile(path.join(jobDir, 'metadata.json'), JSON.stringify({ jobId, status: 'completed', summaryInstruction: '解释结尾' }));
  const registered = new Map();
  apply({ tools: { register: (tool) => registered.set(tool.name, tool) } }, { outputDir });
  const read = registered.get('dsh_watch_video_read_transcript');
  const check = registered.get('dsh_watch_video_check_summary_coverage');
  const save = registered.get('dsh_watch_video_save_summary');
  const session = { agent: { id: 'summary-session' }, signal: new AbortController().signal };
  const summaryMarkdown = '# 中文复习笔记\n\n开头、中段和结尾。';
  assert.deepEqual(await check.execute({ jobId }, session), { totalSections: 3, missingSections: [1, 2, 3], coverageToken: null });
  const first = await read.execute({ jobId }, session);
  assert.equal(first.section, 1);
  assert.equal(first.totalSections, 3);
  assert.equal(first.endOffset, 5999);
  assert.equal(first.summaryInstruction, '解释结尾');
  await assert.rejects(read.execute({ jobId, section: 2 }, { ...session, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const last = await read.execute({ jobId, section: 3 }, session);
  assert.equal(last.endOffset, last.totalCharacters);
  const forgedReceipt = '2' + first.receipt.slice(first.receipt.indexOf('.'));
  const incomplete = await check.execute({ jobId, receipts: [first.receipt, last.receipt, last.receipt, forgedReceipt] }, session);
  assert.deepEqual(incomplete, { totalSections: 3, missingSections: [2], coverageToken: null });
  await assert.rejects(save.execute({ jobId, coverageToken: last.receipt, summaryMarkdown }, session), /Full transcript coverage/);
  await assert.rejects(readFile(path.join(jobDir, 'summary.zh.md')), { code: 'ENOENT' });
  const recovered = await read.execute({ jobId, section: incomplete.missingSections[0] }, session);
  assert.equal(first.text + recovered.text + last.text, transcript);
  assert.deepEqual(await read.execute({ jobId, section: 2 }, session), recovered);
  const receipts = [first.receipt, last.receipt, recovered.receipt];
  const complete = await check.execute({ jobId, receipts }, session);
  assert.deepEqual(complete.missingSections, []);
  assert.ok(complete.coverageToken);
  const otherSession = { ...session, agent: { id: 'other-session' } };
  assert.deepEqual((await check.execute({ jobId, receipts }, otherSession)).missingSections, [1, 2, 3]);
  const saveArgs = { jobId, coverageToken: complete.coverageToken, summaryMarkdown };
  await assert.rejects(save.execute(saveArgs, otherSession), /Full transcript coverage/);
  const result = await save.execute(saveArgs, session);
  assert.equal(await readFile(result.summaryPath, 'utf8'), summaryMarkdown + '\n');
  await writeFile(transcriptPath, '乙' + transcript.slice(1));
  assert.deepEqual((await check.execute({ jobId, receipts }, session)).missingSections, [1, 2, 3]);
  await assert.rejects(save.execute(saveArgs, session), /Full transcript coverage/);
  assert.equal(await readFile(result.summaryPath, 'utf8'), summaryMarkdown + '\n');
});

test('the review tool returns aligned timestamps for a normal subtitle-first job', async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-timed-review-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const config = { outputDir, ytDlpPath: process.execPath, ytDlpPrefixArgs: [path.resolve('tests/fake-ytdlp.mjs')] };
  const tools = new Map();
  apply({ tools: { register: (tool) => tools.set(tool.name, tool) } }, config);
  const session = { agent: { id: 'timed-review' }, signal: new AbortController().signal };
  const result = await tools.get('dsh_watch_video').execute({ url: 'https://example.test/video' }, session);
  const review = await tools.get('dsh_watch_video_read_transcript').execute({ jobId: result.jobId }, session);
  assert.match(review.text, /\[00:00:00,000 – 00:00:02,000\] Hello/);
  assert.match(review.text, /Second line\.$/);
  assert.equal(review.totalSections, 1);
  const coverage = await tools.get('dsh_watch_video_check_summary_coverage').execute({ jobId: result.jobId, receipts: [review.receipt] }, session);
  assert.deepEqual(coverage.missingSections, []);
  assert.ok(coverage.coverageToken);
});

test('job status is process-local and exposes only safe summaries', async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-status-'));
  const yt = path.resolve('tests/fake-ytdlp.mjs');
  const config = { outputDir: out, ytDlpPath: process.execPath, ytDlpPrefixArgs: [yt, '--delay-ms=120'], device: 'cpu', timeoutMs: 2000, maxDurationSeconds: 90, maxFileBytes: 100, maxOutputBytes: 1024 };
  const task = understand({ url: 'https://example.test/video' }, config);
  const waitFor = async (predicate) => { const end = Date.now() + 1000; while (!(await predicate())) { if (Date.now() >= end) throw new Error('condition timed out'); await new Promise((resolve) => setTimeout(resolve, 5)); } };
  await waitFor(() => listJobs().some((job) => job.status === 'running'));
  const running = listJobs(); const jobId = running.find((job) => job.status === 'running').jobId;
  await waitFor(() => getJobStatus(jobId).phase === 'probing_subtitles');
  const status = getJobStatus(jobId);
  assert.equal(status.found, true); assert.equal(status.phase, 'probing_subtitles');
  assert.deepEqual(Object.keys(status), ['jobId', 'status', 'phase', 'createdAt', 'updatedAt', 'method', 'progress', 'message', 'found']);
  await task;
  const completed = getJobStatus(jobId); assert.equal(completed.status, 'completed'); assert.equal(completed.phase, 'completed'); assert.equal(completed.progress, 100);
  assert.equal(JSON.stringify(completed).includes(out), false); assert.equal(JSON.stringify(completed).includes('Promise'), false);
  const missing = getJobStatus('00000000-0000-4000-8000-000000000000'); assert.equal(missing.found, false); assert.equal(missing.status, 'not_found');
  await rm(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test('rejects invalid resource configuration before starting a job', () => {
  for (const key of ['timeoutMs', 'outputLimitBytes', 'maxDurationSeconds', 'maxFileBytes', 'maxOutputBytes', 'retentionDays', 'maxTotalBytes']) {
    assert.throws(() => validateResourceConfig({ [key]: 0 }), new RegExp('invalid configuration: ' + key));
    assert.throws(() => validateResourceConfig({ [key]: 1.5 }), new RegExp('invalid configuration: ' + key));
    assert.throws(() => validateResourceConfig({ [key]: Number.MAX_SAFE_INTEGER + 1 }), new RegExp('invalid configuration: ' + key));
  }
  assert.doesNotThrow(() => validateResourceConfig({ timeoutMs: 1, outputLimitBytes: 1, maxDurationSeconds: 1, maxFileBytes: 1, maxOutputBytes: 1 }));
});

test('understand rejects invalid configuration before creating a job', async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-config-'));
  await assert.rejects(
    () => understand({ url: 'https://example.test/video' }, { outputDir, timeoutMs: 0 }),
    /invalid configuration: timeoutMs/,
  );
  assert.deepEqual(await readdir(outputDir), []);
});

test('cleans TTL and capacity oldest-first while protecting running, current, and linked jobs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-retention-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-outside-'));
  const { access, mkdir, rm, symlink, utimes } = await import('node:fs/promises');
  const makeJob = async (id, status, ageMs, bytes) => {
    const dir = path.join(root, id); await mkdir(dir);
    await writeFile(path.join(dir, 'metadata.json'), JSON.stringify({ jobId: id, status }));
    await writeFile(path.join(dir, 'artifact.bin'), Buffer.alloc(bytes));
    const time = new Date(Date.now() - ageMs); await utimes(dir, time, time); return dir;
  };
  const expired = await makeJob('expired', 'completed', 3 * 86400000, 4);
  const oldest = await makeJob('oldest', 'completed', 80_000, 6);
  const newest = await makeJob('newest', 'completed', 40_000, 6);
  const running = await makeJob('running', 'running', 5 * 86400000, 20);
  const cancelling = await makeJob('cancelling', 'cancelling', 5 * 86400000, 20);
  await writeFile(path.join(outside, 'sentinel.txt'), 'safe');
  await symlink(outside, path.join(root, 'linked-job'), 'junction');
  const result = await cleanupArtifacts(root, { retentionDays: 2, maxTotalBytes: 40, currentJobId: 'newest' });
  assert.deepEqual(result.removed, ['expired', 'oldest']);
  await assert.rejects(() => access(expired));
  await assert.rejects(() => access(oldest));
  await access(newest); await access(running); await access(cancelling); await access(path.join(outside, 'sentinel.txt'));
  await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true });
});

test('validates transcript object and text contract', () => {
  assert.deepEqual(validateTranscript({ text: ' hello ' }), { text: 'hello' });
  assert.throws(() => validateTranscript(null), /must contain an object/);
  assert.throws(() => validateTranscript([]), /must contain an object/);
  assert.throws(() => validateTranscript({ text: '' }), /text must be a non-empty string/);
  assert.throws(() => validateTranscript({ text: '   ' }), /text must be a non-empty string/);
  assert.throws(() => validateTranscript({ text: 42 }), /text must be a non-empty string/);
});

test('rejects malformed transcript segments', () => {
  assert.deepEqual(validateTranscript({ text: 'ok', segments: [{ start: 0, end: 1, text: 'ok' }] }).segments?.length, 1);
  assert.throws(() => validateTranscript({ text: 'ok', segments: {} }), /segments must be an array/);
  assert.throws(() => validateTranscript({ text: 'ok', segments: [{ start: 0, text: 'missing end' }] }), /numeric start\/end and string text/);
  assert.throws(() => validateTranscript({ text: 'ok', segments: [{ start: 2, end: 1, text: 'backwards' }] }), /invalid start\/end range/);
});

test('reports missing and invalid transcript JSON explicitly', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-test-'));
  const file = path.join(dir, 'transcript.json');
  await assert.rejects(() => readTranscript(file), /transcript.json is missing/);
  await writeFile(file, '{not json', 'utf8');
  await assert.rejects(() => readTranscript(file), /contains invalid JSON/);
  await writeFile(file, JSON.stringify({ text: '', segments: [] }), 'utf8');
  await assert.rejects(() => readTranscript(file), /text must be a non-empty string/);
});
