import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { understand } from '../dist/index.js';

const hasFFmpeg = ['ffmpeg', 'ffprobe'].every((command) => spawnSync(command, ['-version']).status === 0);
const requiresFFmpeg = { skip: hasFFmpeg ? false : 'Requires ffmpeg and ffprobe on PATH' };

async function useTemp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-watch-local-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return root;
}

function createVideo(file, subtitles) {
  const tracks = subtitles ? ['-f', 'srt', '-i', subtitles, '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:s', 'mov_text'] : [];
  execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:duration=2',
    '-f', 'lavfi', '-i', 'sine=duration=2', ...tracks, '-t', '2',
    '-c:v', 'mpeg4', '-c:a', 'aac', file,
  ]);
}

test('requires one source and validates local file input before making a job', async (t) => {
  const root = await useTemp(t);
  const config = { outputDir: path.join(root, 'jobs') };
  const missing = path.join(root, 'missing.mp4');
  await assert.rejects(understand({}, config), /exactly one video source/);
  await assert.rejects(understand({ filePath: missing, url: 'https://example.test/video' }, config), /exactly one video source/);
  await assert.rejects(understand({ filePath: './lesson.mp4' }, config), /full local path/);
  await assert.rejects(understand({ filePath: path.join(root, 'notes.txt') }, config), /supported media file/);
  await assert.rejects(understand({ filePath: missing }, config), /was not found/);
  await fs.mkdir(missing);
  await assert.rejects(understand({ filePath: missing }, config), /must point to a file/);
  await assert.rejects(fs.access(config.outputDir), { code: 'ENOENT' });
});

test('prefers a same-name subtitle with short WebVTT timestamps over embedded text', requiresFFmpeg, async (t) => {
  const root = await useTemp(t);
  const video = path.join(root, '第二讲 语音.MP4');
  const embedded = path.join(root, 'embedded.srt');
  await fs.writeFile(embedded, '1\n00:00:00,200 --> 00:00:01,000\nEmbedded text\n');
  createVideo(video, embedded);
  const sidecar = path.join(root, '第二讲 语音.vtt');
  await fs.writeFile(sidecar, 'WEBVTT\n\n00:00.250 --> 00:01.050\n同名字幕\n');
  const result = await understand({ filePath: '"' + video + '"' }, { outputDir: path.join(root, 'jobs') });
  assert.equal(result.method, 'subtitles');
  assert.equal(await fs.readFile(result.transcriptPath, 'utf8'), '同名字幕');
  assert.match(await fs.readFile(result.srtPath, 'utf8'), /00:00:00,250 --> 00:00:01,050/);
  assert.equal(JSON.parse(await fs.readFile(result.metadataPath, 'utf8')).filePath, video);
});

test('reads embedded text subtitles from a local MP4', requiresFFmpeg, async (t) => {
  const root = await useTemp(t);
  const video = path.join(root, 'lecture.mp4');
  const subtitle = path.join(root, 'embedded.srt');
  await fs.writeFile(subtitle, '1\n00:00:00,250 --> 00:00:01,050\nMP4 中的字幕\n');
  createVideo(video, subtitle);
  const result = await understand({ filePath: video }, { outputDir: path.join(root, 'jobs') });
  assert.equal(result.method, 'subtitles');
  assert.equal(await fs.readFile(result.transcriptPath, 'utf8'), 'MP4 中的字幕');
  assert.match(await fs.readFile(result.srtPath, 'utf8'), /00:00:00,250 --> 00:00:01,050/);
});

test('extracts local audio for Whisper and keeps the input intact', requiresFFmpeg, async (t) => {
  const root = await useTemp(t);
  const video = path.join(root, '无字幕 练习.mp4');
  createVideo(video);
  const original = await fs.readFile(video);
  const result = await understand({ filePath: video }, {
    outputDir: path.join(root, 'jobs'), pythonPath: process.execPath, device: 'cpu',
    transcribeScript: path.resolve('tests/fake-transcribe.mjs'),
  });
  assert.equal(result.method, 'whisper');
  assert.equal(await fs.readFile(result.transcriptPath, 'utf8'), 'Fallback transcript.');
  assert.equal((await fs.readFile(path.join(result.jobDir, 'audio.wav'))).subarray(0, 4).toString(), 'RIFF');
  assert.deepEqual(await fs.readFile(video), original);
});

test('samples long audio and raises the Whisper timeout up to the automatic limit', requiresFFmpeg, async (t) => {
  const root = await useTemp(t);
  const audio = path.join(root, 'long-lecture.wav');
  execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=sample_rate=16000:duration=601',
    '-c:a', 'pcm_s16le', audio,
  ]);
  const fake = path.join(root, 'whisper.mjs');
  await fs.writeFile(fake, `
import { writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
const args = process.argv.slice(2);
const sample = args.includes('--local-files-only');
await setTimeout(sample ? 950 : 2400);
await writeFile(args[args.indexOf('--output') + 1], JSON.stringify({ text: sample ? 'Sample text' : 'Full lecture' }));
`);
  const config = {
    outputDir: path.join(root, 'jobs'), autoInstallDependencies: false, device: 'cpu',
    pythonPath: process.execPath, pythonPrefixArgs: [fake], timeoutMs: 2000, maxAutoTimeoutMs: 4000,
  };
  const result = await understand({ filePath: audio }, config);
  assert.equal(result.method, 'whisper');
  assert.equal(result.transcriptionTiming.audioSeconds, 601);
  assert.equal(result.transcriptionTiming.sampleSeconds, 120);
  assert.equal(result.transcriptionTiming.sampleTimedOut, false);
  assert.equal(result.transcriptionTiming.baseTimeoutMs, 2000);
  assert.equal(result.transcriptionTiming.timeoutMs, 4000);
  assert.ok(result.transcriptionTiming.elapsedMs > 2000);
  assert.equal(await fs.readFile(result.transcriptPath, 'utf8'), 'Full lecture');
  assert.deepEqual(JSON.parse(await fs.readFile(result.metadataPath, 'utf8')).transcriptionTiming, result.transcriptionTiming);
  await assert.rejects(fs.access(path.join(result.jobDir, 'source.whisper-sample')), { code: 'ENOENT' });
  await assert.rejects(understand({ filePath: audio }, { ...config, maxAutoTimeoutMs: 0 }), /timed out after 2 s/);
});

test('enforces duration and audio size limits for local media', requiresFFmpeg, async (t) => {
  const root = await useTemp(t);
  const video = path.join(root, 'lecture.mp4');
  createVideo(video);
  const config = { outputDir: path.join(root, 'jobs') };
  await assert.rejects(understand({ filePath: video }, { ...config, maxDurationSeconds: 1 }), /maxDurationSeconds/);
  await assert.rejects(understand({ filePath: video }, { ...config, maxFileBytes: 100 }), /maxFileBytes/);
});
