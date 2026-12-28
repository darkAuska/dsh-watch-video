import { execFile, spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { inspectWindowsRuntimeCache, managedModelDownloadBytes, windowsRuntime } from './windows-runtime.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import Schema from '@deepseek-ai/schemastery';
export const name = 'dsh-watch-video';
export const inject = ['tools'];
export const Config = Schema.object({
    outputDir: Schema.string().required(), ytDlpPath: Schema.string(), pythonPath: Schema.string(),
    ffmpegPath: Schema.string(), ffprobePath: Schema.string(), autoInstallDependencies: Schema.boolean().default(true),
    transcribeScript: Schema.string(), ytDlpPrefixArgs: Schema.array(String), pythonPrefixArgs: Schema.array(String),
    device: Schema.string().default('cuda'), computeType: Schema.string().default('int8_float16'), language: Schema.string(),
    timeoutMs: Schema.number().default(15 * 60 * 1000), maxAutoTimeoutMs: Schema.number().default(120 * 60 * 1000),
    outputLimitBytes: Schema.number(),
    maxDurationSeconds: Schema.number().default(60 * 60), maxFileBytes: Schema.number().default(500 * 1024 * 1024),
    maxOutputBytes: Schema.number().default(1024 * 1024),
    retentionDays: Schema.number().default(30), maxTotalBytes: Schema.number().default(10 * 1024 * 1024 * 1024),
    maxConcurrentTranscriptions: Schema.number().default(1), staleJobAfterMs: Schema.number().default(6 * 60 * 60 * 1000), heartbeatIntervalMs: Schema.number().default(30 * 1000),
});
const defaultTranscribeScript = fileURLToPath(new URL('../scripts/transcribe.py', import.meta.url));
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_AUTO_TIMEOUT_MS = 120 * 60 * 1000;
const MIN_ESTIMATED_AUDIO_SECONDS = 10 * 60;
const TRANSCRIPTION_SAMPLE_SECONDS = 2 * 60;
const TRANSCRIPTION_SAMPLE_TIMEOUT_MS = 3 * 60 * 1000;
const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;
const DEFAULT_MAX_DURATION_SECONDS = 3600;
const DEFAULT_MAX_FILE_BYTES = 500 * 1024 * 1024;
export const JOB_INSTANCE_ID = crypto.randomUUID();
export const JOB_INSTANCE_STARTED_AT = new Date().toISOString();
export const DEFAULT_STALE_JOB_AFTER_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 1000;
const RESOURCE_LIMITS = {
    timeoutMs: [1, 24 * 60 * 60 * 1000],
    maxAutoTimeoutMs: [0, 24 * 60 * 60 * 1000],
    outputLimitBytes: [1, 64 * 1024 * 1024],
    maxDurationSeconds: [1, 24 * 60 * 60],
    maxFileBytes: [1, 10 * 1024 * 1024 * 1024],
    maxOutputBytes: [1, 64 * 1024 * 1024],
    retentionDays: [1, 3650],
    maxTotalBytes: [1, 100 * 1024 * 1024 * 1024],
    maxConcurrentTranscriptions: [1, 4],
    staleJobAfterMs: [5 * 60 * 1000, 7 * 24 * 60 * 60 * 1000],
    heartbeatIntervalMs: [1000, 60 * 60 * 1000],
};
export function validateResourceConfig(config) {
    for (const [name, bounds] of Object.entries(RESOURCE_LIMITS)) {
        const value = config[name];
        if (value === undefined)
            continue;
        const [minimum, maximum] = bounds;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
            const integer = minimum === 0 ? 'an integer' : 'a finite positive integer';
            throw new Error('invalid configuration: ' + name + ' must be ' + integer + ' between ' + minimum + ' and ' + maximum);
        }
    }
}
const SUBTITLE_TIME = /^(?:(\d{2,}):)?(\d{2}):(\d{2})[.,](\d{3})$/;
const SUBTITLE_CUE = /^((?:\d{2,}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{2,}:)?\d{2}:\d{2}[.,]\d{3})(?:\s+.*)?$/;
function parseTimestamp(value) {
    const match = SUBTITLE_TIME.exec(value);
    if (!match)
        throw new Error('invalid subtitle timestamp: ' + value);
    const hours = Number(match[1] ?? 0);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const milliseconds = Number(match[4]);
    if (minutes >= 60 || seconds >= 60 || !Number.isFinite(hours))
        throw new Error('invalid subtitle timestamp: ' + value);
    return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}
function cleanCueText(lines) {
    return lines.map((line) => decodeEntities(line.replace(/<[^>]*>/g, '').trim())).join('\n').trim();
}
export function parseSubtitleCues(source) {
    const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const cues = [];
    const seenCues = new Set();
    let index = 0;
    while (index < lines.length) {
        const line = lines[index].trim();
        if (!line) {
            index++;
            continue;
        }
        if (/^(NOTE|STYLE|REGION)(?:\s|$)/i.test(line)) {
            index++;
            while (index < lines.length && lines[index].trim())
                index++;
            continue;
        }
        if (/^WEBVTT(?:\s|$)/i.test(line)) {
            index++;
            continue;
        }
        const match = SUBTITLE_CUE.exec(line);
        if (!match) {
            index++;
            continue;
        }
        const start = parseTimestamp(match[1]);
        const end = parseTimestamp(match[2]);
        const textLines = [];
        index++;
        // Joined media fragments can omit the blank line before the next cue.
        while (index < lines.length) {
            const textLine = lines[index].trim();
            if (!textLine || SUBTITLE_CUE.test(textLine))
                break;
            textLines.push(lines[index]);
            index++;
        }
        const text = cleanCueText(textLines);
        if (!text) {
            if (end <= start)
                throw new Error('invalid subtitle cue time range');
            continue;
        }
        const key = JSON.stringify([start, end, text]);
        if (seenCues.has(key))
            continue;
        seenCues.add(key);
        cues.push({ start, end, text });
    }
    return cues;
}
function formatSrtTimestamp(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
        throw new Error('invalid SRT timestamp');
    const millisecondsTotal = Math.round(seconds * 1000);
    const hours = Math.floor(millisecondsTotal / 3_600_000);
    const minutes = Math.floor(millisecondsTotal / 60_000) % 60;
    const secs = Math.floor(millisecondsTotal / 1000) % 60;
    const milliseconds = millisecondsTotal % 1000;
    return [hours, minutes, secs].map((part) => String(part).padStart(2, '0')).join(':') + ',' + String(milliseconds).padStart(3, '0');
}
export function formatSrt(segments, jobPath = 'job') {
    const cues = [];
    for (const [index, segment] of segments.entries()) {
        if (segment === null || typeof segment !== 'object' || typeof segment.start !== 'number' || !Number.isFinite(segment.start) || segment.start < 0 || typeof segment.end !== 'number' || !Number.isFinite(segment.end) || segment.end <= segment.start || typeof segment.text !== 'string') {
            throw new Error('invalid subtitle segment for job ' + jobPath + ', segment ' + (index + 1));
        }
        const text = cleanCueText(segment.text.replace(/\r\n?/g, '\n').split('\n'));
        if (!text)
            continue;
        const start = formatSrtTimestamp(segment.start);
        const end = formatSrtTimestamp(segment.end);
        if (start === end)
            throw new Error('invalid subtitle segment for job ' + jobPath + ', segment ' + (index + 1) + ': rounded end must be greater than start');
        cues.push(String(cues.length + 1) + '\r\n' + start + ' --> ' + end + '\r\n' + text.replace(/\n/g, '\r\n'));
    }
    return cues.length ? cues.join('\r\n\r\n') + '\r\n' : '';
}
function matchesTimedTranscript(text, segments) {
    const lines = segments.map((segment) => segment.text);
    return lines.join('\n') === text || lines.join(' ') === text;
}
function getBilibiliVideoPage(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return undefined;
    }
    if (!['http:', 'https:'].includes(url.protocol) || !['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(url.hostname)) {
        return undefined;
    }
    const video = /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d*)\/?$/i.exec(url.pathname);
    if (!video)
        return undefined;
    const part = url.searchParams.getAll('p').at(-1);
    if (part !== undefined && !/^[1-9]\d*$/.test(part))
        return undefined;
    const page = new URL('https://www.bilibili.com/video/' + video[1] + '/');
    if (part !== undefined)
        page.searchParams.set('p', part);
    return page;
}
const resolvedVideoPageFile = 'source.webpage-url.json';
async function readResolvedBilibiliVideoPage(jobDir, signal) {
    const filePath = path.join(jobDir, resolvedVideoPageFile);
    try {
        const stat = await fs.lstat(filePath);
        if (!stat.isFile() || stat.size > 16_384)
            return undefined;
        const lastLine = (await fs.readFile(filePath, { encoding: 'utf8', signal })).trimEnd().split('\n').at(-1);
        const url = JSON.parse(lastLine ?? '');
        return typeof url === 'string' ? getBilibiliVideoPage(url) : undefined;
    }
    catch {
        throwIfCancelled(signal);
        return undefined;
    }
}
function formatBilibiliTranscript(segments, page) {
    const lines = ['# Transcript'];
    const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
    for (const segment of segments) {
        const seconds = Math.floor(segment.start);
        const time = formatSrtTimestamp(seconds).split(',')[0].replace(/^00:/, '');
        page.searchParams.set('t', String(seconds));
        for (const { segment: sentence } of sentences.segment(segment.text.replace(/[\r\n]+/g, ' '))) {
            const text = sentence.trim().replace(/[\\\x60*_[\]<>~]/g, '\\$&').replace(/&/g, '&amp;');
            if (text)
                lines.push('[' + time + '](' + page.href + ')｜' + text);
        }
    }
    return lines.join('\n\n') + '\n';
}
function isWindowsReplaceError(error, platform = process.platform) {
    const code = error?.code;
    return platform === 'win32' && (code === 'EEXIST' || code === 'EPERM' || code === 'ENOTEMPTY');
}
export function createDefaultAtomicFileOps(platform = process.platform) {
    return {
        platform,
        writeFile: (file, data, encoding) => fs.writeFile(file, data, encoding),
        rename: (from, to) => fs.rename(from, to),
        copyFile: (from, to) => fs.copyFile(from, to),
        unlink: (file) => fs.rm(file, { force: true })
    };
}
/**
 * Replaces through rename first. Windows has no public Node binding for the
 * strict ReplaceFileW operation; its fallback copies over the target and is
 * therefore compatibility-only, not a strict atomic replacement.
 */
export async function writeFileAtomic(filePath, content, ops = createDefaultAtomicFileOps()) {
    const temporary = path.join(path.dirname(filePath), '.' + path.basename(filePath) + '-' + crypto.randomUUID() + '.tmp');
    try {
        await ops.writeFile(temporary, content, 'utf8');
        try {
            await ops.rename(temporary, filePath);
        }
        catch (error) {
            if (!isWindowsReplaceError(error, ops.platform) || !ops.copyFile)
                throw error;
            await ops.copyFile(temporary, filePath);
            await ops.unlink(temporary);
        }
    }
    catch (error) {
        await ops.unlink(temporary).catch(() => undefined);
        throw error;
    }
}
export async function writeSrtAtomic(filePath, content, ops) {
    return writeFileAtomic(filePath, content, ops);
}
async function directorySize(dir) {
    let total = 0;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink())
            continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory())
            total += await directorySize(fullPath);
        else if (entry.isFile())
            total += (await fs.stat(fullPath)).size;
    }
    return total;
}
/** Remove only safe, non-running job directories before starting a new job. */
export async function cleanupArtifacts(outputDir, options = {}) {
    validateResourceConfig({ retentionDays: options.retentionDays, maxTotalBytes: options.maxTotalBytes });
    const root = path.resolve(outputDir);
    const now = options.now ?? Date.now();
    const retentionDays = options.retentionDays ?? 30;
    const maxTotalBytes = options.maxTotalBytes ?? 10 * 1024 * 1024 * 1024;
    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    const entries = [];
    let total = 0;
    for (const item of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
        if (!item.isDirectory() || item.isSymbolicLink())
            continue;
        const fullPath = path.resolve(root, item.name);
        if (path.dirname(fullPath) !== root)
            continue;
        let metadata;
        try {
            metadata = JSON.parse(await fs.readFile(path.join(fullPath, 'metadata.json'), 'utf8'));
            if (metadata.jobId !== item.name)
                continue;
        }
        catch {
            continue;
        }
        const stat = await fs.stat(fullPath);
        const size = await directorySize(fullPath);
        total += size;
        entries.push({ name: item.name, fullPath, modifiedAt: stat.mtimeMs, size, running: metadata.status === 'running' || metadata.status === 'cancelling', deletable: !['running', 'cancelling'].includes(metadata.status) && item.name !== options.currentJobId });
    }
    entries.sort((a, b) => a.modifiedAt - b.modifiedAt || a.name.localeCompare(b.name));
    const removed = [];
    for (const entry of entries) {
        if (!entry.deletable || (entry.modifiedAt >= cutoff && total <= maxTotalBytes))
            continue;
        await fs.rm(entry.fullPath, { recursive: true, force: true });
        total -= entry.size;
        removed.push(entry.name);
    }
    return { removed, totalBytes: total };
}
export async function recoverInterruptedJobs(outputDir, options = {}) {
    const staleJobAfterMs = options.staleJobAfterMs ?? DEFAULT_STALE_JOB_AFTER_MS;
    validateResourceConfig({ staleJobAfterMs });
    const root = path.resolve(outputDir);
    const now = options.now ?? Date.now();
    const result = { recovered: [], skipped: [], cleanupErrors: [] };
    const items = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
        if (!item.isDirectory() || item.isSymbolicLink() || !JOB_ID_PATTERN.test(item.name))
            continue;
        const jobDir = path.resolve(root, item.name);
        if (path.dirname(jobDir) !== root)
            continue;
        const metadataPath = path.join(jobDir, 'metadata.json');
        let metadata;
        try {
            metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
        }
        catch {
            result.skipped.push({ jobId: item.name, reason: 'invalid_metadata' });
            continue;
        }
        if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata) || metadata.jobId !== item.name || typeof metadata.status !== 'string' || !JOB_ID_PATTERN.test(metadata.jobId)) {
            result.skipped.push({ jobId: item.name, reason: 'invalid_metadata_structure' });
            continue;
        }
        if (metadata.status !== 'running' && metadata.status !== 'cancelling')
            continue;
        if (activeJobs.has(item.name)) {
            result.skipped.push({ jobId: item.name, reason: 'active_in_current_process' });
            continue;
        }
        const heartbeat = Date.parse(metadata.heartbeatAt);
        if (!metadata.heartbeatAt || !Number.isFinite(heartbeat)) {
            result.skipped.push({ jobId: item.name, reason: 'missing_or_invalid_heartbeat' });
            continue;
        }
        if (heartbeat > now) {
            result.skipped.push({ jobId: item.name, reason: 'heartbeat_in_future' });
            continue;
        }
        if (now - heartbeat <= staleJobAfterMs) {
            result.skipped.push({ jobId: item.name, reason: 'heartbeat_is_fresh' });
            continue;
        }
        const cleanupErrors = [];
        try {
            for (const child of await fs.readdir(jobDir, { withFileTypes: true })) {
                if (child.name === 'metadata.json' || child.isSymbolicLink())
                    continue;
                const childPath = path.resolve(jobDir, child.name);
                if (path.dirname(childPath) !== jobDir)
                    continue;
                try {
                    await fs.rm(childPath, { recursive: child.isDirectory(), force: true });
                }
                catch (error) {
                    cleanupErrors.push(child.name + ': ' + (error instanceof Error ? error.message : String(error)));
                }
            }
            metadata.status = 'interrupted';
            metadata.phase = 'interrupted';
            metadata.reason = RECOVERY_REASON;
            metadata.message = RECOVERY_MESSAGE;
            metadata.updatedAt = new Date(now).toISOString();
            if (cleanupErrors.length)
                metadata.cleanupError = cleanupErrors.join('; ');
            await writeFileAtomic(metadataPath, JSON.stringify(metadata, null, 2));
            const summary = { jobId: item.name, status: 'interrupted', phase: 'interrupted', createdAt: metadata.jobCreatedAt || metadata.createdAt || metadata.updatedAt, updatedAt: metadata.updatedAt, method: metadata.method || null, progress: null, message: RECOVERY_MESSAGE, found: true };
            rememberFinished(item.name, summary);
            result.recovered.push(item.name);
            if (cleanupErrors.length)
                result.cleanupErrors.push({ jobId: item.name, error: metadata.cleanupError });
        }
        catch (error) {
            result.cleanupErrors.push({ jobId: item.name, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return result;
}
export function validateTranscript(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('transcript protocol error: transcript.json must contain an object');
    const transcript = value;
    if (typeof transcript.text !== 'string' || !transcript.text.trim())
        throw new Error('transcript protocol error: text must be a non-empty string');
    if (transcript.segments === undefined)
        return { text: transcript.text.trim() };
    if (!Array.isArray(transcript.segments))
        throw new Error('transcript protocol error: segments must be an array');
    for (const [index, segment] of transcript.segments.entries()) {
        if (segment === null || typeof segment !== 'object' || Array.isArray(segment))
            throw new Error('transcript protocol error: segments[' + index + '] must be an object with start, end, and text');
        const item = segment;
        if (typeof item.start !== 'number' || !Number.isFinite(item.start) || typeof item.end !== 'number' || !Number.isFinite(item.end) || typeof item.text !== 'string')
            throw new Error('transcript protocol error: segments[' + index + '] must contain numeric start/end and string text');
        if (item.start < 0 || item.end <= item.start)
            throw new Error('transcript protocol error: segments[' + index + '] has invalid start/end range');
    }
    return { text: transcript.text.trim(), segments: transcript.segments };
}
export async function readTranscript(transcriptPath) {
    let raw;
    try {
        raw = await fs.readFile(transcriptPath, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            throw new Error('transcript protocol error: transcript.json is missing');
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error('transcript protocol error: transcript.json contains invalid JSON');
    }
    return validateTranscript(parsed);
}
function isBlockedIpv4(host) {
    const parts = host.split('.').map(Number);
    const n = parts.reduce((value, part) => value * 256 + part, 0);
    return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 ||
        (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
        (parts[0] === 169 && parts[1] === 254) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && (parts[1] === 0 || parts[1] === 168)) ||
        (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) || parts[0] >= 224 ||
        n === 0x64400000 || (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) || (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) || (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) || n === 0xc0000200 || n === 0xc0000201 || n === 0xc0000202 || n === 0xc0000203;
}
function isBlockedIpv6(host) {
    const normalized = host.toLowerCase().replace(/^\[|\]$/g, '');
    if (normalized === '::1' || normalized === '::' || normalized.startsWith('ff'))
        return true;
    if (normalized.startsWith('::ffff:')) {
        const hex = normalized.slice(7).split(':');
        if (hex.length === 2)
            return isBlockedIpv4([parseInt(hex[0].slice(0, 2), 16), parseInt(hex[0].slice(2), 16), parseInt(hex[1].slice(0, 2), 16), parseInt(hex[1].slice(2), 16)].join('.'));
    }
    const first = parseInt(normalized.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00)
        return true;
    const mapped = normalized.match(/^(?:0*:){5}(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i);
    return Boolean(mapped && isBlockedIpv4(mapped[1]));
}
export function validateUrl(value) {
    if (/[\u0000-\u001f\u007f]/.test(value))
        throw new Error('url must not contain control characters');
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('url must use http or https');
    if (url.username || url.password)
        throw new Error('url must not contain credentials');
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const ipVersion = net.isIP(host);
    if ((ipVersion === 4 && isBlockedIpv4(host)) || (ipVersion === 6 && isBlockedIpv6(host))) {
        throw new Error('url host must not be localhost, loopback, private, link-local, metadata, or reserved IP');
    }
    if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal')
        throw new Error('url host must not be localhost or metadata');
    return url;
}
export class JobCancelledError extends Error {
    constructor() { super('job cancelled by user'); this.name = 'JobCancelledError'; }
}
function throwIfCancelled(signal) { if (signal?.aborted)
    throw new JobCancelledError(); }
export function terminateProcessTree(child, ops = {}) {
    if (child.pid === undefined)
        return;
    const platform = ops.platform ?? process.platform;
    if (platform === 'win32') {
        if (ops.taskkill)
            ops.taskkill(child.pid);
        else
            execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => { if (error)
                child.kill('SIGKILL'); });
        return;
    }
    try {
        if (ops.killGroup)
            ops.killGroup(child.pid);
        else
            process.kill(-child.pid, 'SIGKILL');
    }
    catch {
        if (ops.killChild)
            ops.killChild();
        else
            child.kill('SIGKILL');
    }
}
export function resolvePythonPath(pluginRoot = fileURLToPath(new URL('..', import.meta.url))) {
    const candidates = process.platform === 'win32'
        ? [path.join(pluginRoot, '.venv', 'Scripts', 'python.exe'), path.join(pluginRoot, '.venv', 'bin', 'python')]
        : [path.join(pluginRoot, '.venv', 'bin', 'python'), path.join(pluginRoot, '.venv', 'Scripts', 'python.exe')];
    return candidates.find((candidate) => existsSync(candidate)) || 'python';
}
function usesManagedWindowsRuntime(config) {
    return process.platform === 'win32' && process.arch === 'x64' && config.autoInstallDependencies !== false;
}
function findWindowsPathExecutable(name) {
    return (process.env.PATH || '').split(path.delimiter)
        .map(dir => dir.replace(/^"|"$/g, '')).filter(dir => path.isAbsolute(dir))
        .map(dir => path.join(dir, name + '.exe')).find(file => existsSync(file));
}
export function run(file, args, cwd, options = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const outputLimitBytes = options.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT;
    return new Promise((resolve) => {
        let settled = false, stdout = '', stderr = '', stdoutBytes = 0, stderrBytes = 0, timedOut = false, outputLimitExceeded = false, cancelled = false;
        let terminationReason;
        let terminationRequested = false;
        if (options.signal?.aborted) {
            resolve({ ok: false, stdout, stderr: 'job cancelled by user', cancelled: true, terminationReason: 'cancel' });
            return;
        }
        const child = spawn(file, args, { cwd, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
        const terminate = (reason) => {
            if (terminationRequested)
                return;
            terminationRequested = true;
            terminationReason = reason;
            terminateProcessTree(child);
        };
        const onAbort = () => { cancelled = true; terminate('cancel'); };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        const finish = (result) => { if (!settled) {
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            resolve(result);
        } };
        const boundedText = (chunk, keepTail) => {
            const combined = Buffer.concat([Buffer.from(keepTail ? stderr : stdout, 'utf8'), chunk]);
            let start = keepTail ? Math.max(0, combined.byteLength - outputLimitBytes) : 0;
            let end = keepTail ? combined.byteLength : Math.min(outputLimitBytes, combined.byteLength);
            while (start < end) {
                try {
                    return new TextDecoder('utf-8', { fatal: true }).decode(combined.subarray(start, end));
                }
                catch {
                    if (keepTail)
                        start++;
                    else
                        end--;
                }
            }
            return '';
        };
        const append = (kind, chunk) => {
            if (kind === 'stdout') {
                stdoutBytes += chunk.byteLength;
                stdout = boundedText(chunk, false);
            }
            else {
                stderrBytes += chunk.byteLength;
                stderr = boundedText(chunk, true);
            }
            if (stdoutBytes > outputLimitBytes || stderrBytes > outputLimitBytes) {
                outputLimitExceeded = true;
                terminate('outputLimitExceeded');
            }
        };
        child.stdout.on('data', (chunk) => append('stdout', chunk));
        child.stderr.on('data', (chunk) => append('stderr', chunk));
        child.on('error', (error) => finish({ ok: false, stdout, stderr: stderr || error.message, stdoutBytes, stderrBytes, stdoutStrategy: 'prefix', stderrStrategy: 'tail', timedOut, outputLimitExceeded, cancelled, terminationReason, errorCode: error.code, diagnosticMessage: error.message }));
        child.on('close', (code) => finish({ ok: code === 0 && !timedOut && !outputLimitExceeded && !cancelled, stdout, stderr: cancelled ? 'job cancelled by user' : timedOut ? (stderr || 'process timed out') : outputLimitExceeded ? (stderr || 'process output exceeded limit') : stderr, stdoutBytes, stderrBytes, stdoutStrategy: 'prefix', stderrStrategy: 'tail', timedOut, outputLimitExceeded, cancelled, terminationReason, diagnosticMessage: terminationReason === 'outputLimitExceeded' ? 'process output exceeded limit' : terminationReason ? 'process ' + terminationReason + ' exceeded the configured boundary' : undefined, exitCode: code }));
        const timer = setTimeout(() => { timedOut = true; terminate('timeout'); }, timeoutMs);
    });
}
const MIB = 1024 ** 2;
const mediaToolStates = ['available', 'auto_setup', 'missing', 'unknown'];
const transcriptionRuntimeStates = [...mediaToolStates, 'custom'];
async function freeDiskMiB(directory) {
    if (!directory)
        return null;
    let current = path.resolve(directory);
    for (;;) {
        try {
            const info = await fs.statfs(current);
            return Math.floor(info.bavail * info.bsize / MIB);
        }
        catch (error) {
            const code = error.code;
            const parent = path.dirname(current);
            if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current)
                return null;
            current = parent;
        }
    }
}
const whisperEnvironmentProbe = [
    'import json, os, shutil',
    'result = {"whisperAvailable": False, "cudaDevices": None, "modelCached": None, "cacheFreeMiB": None}',
    'try:',
    '    import faster_whisper, ctranslate2',
    '    result["whisperAvailable"] = True',
    '    result["cudaDevices"] = ctranslate2.get_cuda_device_count()',
    '    if result["cudaDevices"]:',
    '        ctranslate2.get_supported_compute_types("cuda")',
    'except Exception:',
    '    result["cudaDevices"] = None',
    'try:',
    '    from huggingface_hub import try_to_load_from_cache',
    '    from huggingface_hub.constants import HF_HUB_CACHE',
    '    model = try_to_load_from_cache("Systran/faster-whisper-large-v3", "model.bin")',
    '    result["modelCached"] = isinstance(model, str) and os.path.isfile(model)',
    '    cache = os.path.abspath(HF_HUB_CACHE)',
    '    while not os.path.isdir(cache) and os.path.dirname(cache) != cache:',
    '        cache = os.path.dirname(cache)',
    '    result["cacheFreeMiB"] = shutil.disk_usage(cache).free // 1048576',
    'except Exception:',
    '    pass',
    'print(json.dumps(result))',
].join('\n');
async function checkVideoRequirements(config, signal) {
    const managed = usesManagedWindowsRuntime(config) ? await inspectWindowsRuntimeCache() : undefined;
    const python = resolvePythonPath();
    const managedSpeech = !config.pythonPath && !config.transcribeScript && python === 'python' ? managed : undefined;
    const hasSystemTar = Boolean(managed && existsSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')));
    const options = { signal, timeoutMs: 10_000, outputLimitBytes: 16 * 1024 };
    const probe = (executable, args) => run(executable, args, path.dirname(defaultTranscribeScript), options);
    async function checkMediaTool(configured, name, args, cached, autoSetup) {
        const fromPath = managed ? findWindowsPathExecutable(name) : undefined;
        const result = await probe(configured || fromPath || cached || name, args);
        if (result.ok)
            return 'available';
        if (result.timedOut)
            return 'unknown';
        return autoSetup && !configured && !fromPath ? 'auto_setup' : 'missing';
    }
    const [ytDlp, ffmpeg, ffprobe, speech, graphics, outputFreeMiB, managedCacheFreeMiB] = await Promise.all([
        checkMediaTool(config.ytDlpPath, 'yt-dlp', ['--ignore-config', '--version'], managed?.ytDlpPath, Boolean(managed)),
        checkMediaTool(config.ffmpegPath, 'ffmpeg', ['-version'], managed?.ffmpegPath, hasSystemTar),
        checkMediaTool(config.ffprobePath, 'ffprobe', ['-version'], managed?.ffprobePath, hasSystemTar),
        probe(config.pythonPath || managedSpeech?.pythonPath || python, [...(config.pythonPrefixArgs || []), '-B', '-c', whisperEnvironmentProbe]),
        probe('nvidia-smi', ['--query-gpu=memory.total,memory.free', '--format=csv,noheader,nounits']),
        freeDiskMiB(config.outputDir),
        freeDiskMiB(managedSpeech?.root),
    ]);
    signal.throwIfAborted();
    let environment = {};
    if (speech.ok) {
        try {
            environment = JSON.parse(speech.stdout) || {};
        }
        catch { /* An unexpected executable response leaves the readiness unknown. */ }
    }
    const asCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const nvidiaMemory = [];
    if (graphics.ok) {
        for (const line of graphics.stdout.split(/\r?\n/)) {
            const memory = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line);
            if (memory)
                nvidiaMemory.push({ totalMiB: Number(memory[1]), freeMiB: Number(memory[2]) });
        }
    }
    const custom = Boolean(config.transcribeScript);
    let transcriptionRuntime = 'unknown';
    if (custom)
        transcriptionRuntime = 'custom';
    else if (environment.whisperAvailable === true)
        transcriptionRuntime = 'available';
    else if (managedSpeech && hasSystemTar && speech.errorCode === 'ENOENT')
        transcriptionRuntime = 'auto_setup';
    else if (environment.whisperAvailable === false || speech.errorCode === 'ENOENT')
        transcriptionRuntime = 'missing';
    return {
        cpuThreads: os.availableParallelism(),
        ramTotalMiB: Math.floor(os.totalmem() / MIB),
        ramFreeMiB: Math.floor(os.freemem() / MIB),
        outputFreeMiB,
        cacheFreeMiB: custom ? null : managedSpeech ? managedCacheFreeMiB : asCount(environment.cacheFreeMiB),
        modelCached: custom ? null : managedSpeech ? managedSpeech.modelCached
            : typeof environment.modelCached === 'boolean' ? environment.modelCached : null,
        modelDownloadMiB: custom ? null : Math.ceil(managedModelDownloadBytes / MIB),
        configuredDevice: config.device || 'cuda',
        timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxAutoTimeoutMs: config.maxAutoTimeoutMs ?? DEFAULT_MAX_AUTO_TIMEOUT_MS,
        cudaDevices: custom ? null : asCount(environment.cudaDevices),
        nvidiaMemory,
        transcriptionRuntime,
        mediaTools: { ytDlp, ffmpeg, ffprobe },
    };
}
function requirementsTool(config) {
    const integer = { type: 'integer', required: true };
    const nullableInteger = { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true };
    const toolStatus = { type: 'string', enum: mediaToolStates, required: true };
    return defineTool({
        name: 'dsh_watch_video_check_requirements',
        description: 'Check this computer before a video transcription. Reports CPU, RAM, free disk space, NVIDIA memory, and local tool and Whisper runtime availability. Use when the user asks if their computer is suitable or why a long video may time out.',
        parameters: {},
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    cpuThreads: integer, ramTotalMiB: integer, ramFreeMiB: integer,
                    outputFreeMiB: nullableInteger, cacheFreeMiB: nullableInteger,
                    modelCached: { oneOf: [{ type: 'boolean' }, { type: 'null' }], required: true },
                    modelDownloadMiB: nullableInteger,
                    configuredDevice: { type: 'string', required: true },
                    timeoutMs: integer, maxAutoTimeoutMs: integer, cudaDevices: nullableInteger,
                    nvidiaMemory: {
                        type: 'array', required: true,
                        items: { type: 'object', additionalProperties: false, properties: { totalMiB: integer, freeMiB: integer } },
                    },
                    transcriptionRuntime: { type: 'string', enum: transcriptionRuntimeStates, required: true },
                    mediaTools: {
                        type: 'object', required: true, additionalProperties: false,
                        properties: { ytDlp: toolStatus, ffmpeg: toolStatus, ffprobe: toolStatus },
                    },
                } },
            render: (_args, value) => [
                { type: 'text', text: JSON.stringify(value) },
                { type: 'text', text: 'Explain readiness for subtitles and Whisper separately. CUDA detection does not load the model. For long audio, the built-in Whisper workflow uses a sample to estimate runtime and can raise the transcription limit up to maxAutoTimeoutMs.' },
            ],
        },
        execute: (_args, exec) => checkVideoRequirements(config, exec.signal),
    });
}
export function formatTranscriptPreview(text) {
    const excerpt = Array.from(text.slice(0, 2000)).slice(0, 1000).join('');
    return '# Transcript Preview\n\n' + excerpt.split(/\n+/).filter(Boolean).slice(0, 24).join('\n') + '\n';
}
const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
function decodeEntities(text) { return text.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (entity) => HTML_ENTITIES[entity]); }
export function cleanSubtitle(source, format) {
    const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const output = [];
    let skip = false;
    for (const raw of lines) {
        const line = raw.trim();
        if (/^(NOTE|STYLE|REGION)(?:\s|$)/i.test(line)) {
            skip = true;
            continue;
        }
        if (!line) {
            skip = false;
            continue;
        }
        if (skip || /^WEBVTT(?:\s|$)/i.test(line) || /^X-TIMESTAMP-MAP=/i.test(line))
            continue;
        if (/^\d+$/.test(line) || /\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(line) || /-->/.test(line))
            continue;
        const cleaned = decodeEntities(line.replace(/<[^>]*>/g, '').replace(/\s+$/g, '').trim());
        if (cleaned && output[output.length - 1] !== cleaned)
            output.push(cleaned);
    }
    return output.join('\n').trim();
}
function languageMatches(candidate, requested) {
    if (!requested)
        return false;
    const a = candidate.toLowerCase().replace(/_/g, '-');
    const b = requested.toLowerCase().replace(/_/g, '-');
    return a === b || a.split('-')[0] === b.split('-')[0];
}
export function selectSubtitle(files, requested) {
    return [...files].sort((a, b) => {
        const manual = Number(Boolean(b.manual)) - Number(Boolean(a.manual));
        if (manual)
            return manual;
        const language = Number(languageMatches(b.language || '', requested)) - Number(languageMatches(a.language || '', requested));
        if (language)
            return language;
        return a.name.localeCompare(b.name);
    })[0];
}
const LOCAL_MEDIA_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.mp3', '.m4a', '.wav', '.flac', '.ogg', '.opus']);
const LOCAL_MEDIA_FORMATS = 'mov,matroska,webm,avi,mp3,wav,flac,ogg';
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'mov_text', 'webvtt', 'ass', 'ssa', 'text']);
async function resolveMediaSource({ url, filePath }) {
    if ((url === undefined) === (filePath === undefined)) {
        throw new Error('Provide exactly one video source: a web link (url) or an absolute local path (filePath).');
    }
    if (url !== undefined)
        return { kind: 'url', value: validateUrl(url).href };
    const localPath = filePath.trim().replace(/^"(.*)"$/, '$1');
    if (/[\u0000-\u001f\u007f]/.test(localPath) || !path.isAbsolute(localPath)
        || (process.platform === 'win32' && path.parse(localPath).root.length === 1)) {
        throw new Error('filePath must be a full local path such as D:\\Courses\\lesson.mp4.');
    }
    if (!LOCAL_MEDIA_EXTENSIONS.has(path.extname(localPath).toLowerCase())) {
        throw new Error('filePath must point to a supported media file such as MP4, MKV, MP3, or WAV.');
    }
    const input = await fs.stat(localPath).catch((error) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
            throw new Error('Local media file was not found. Check filePath.');
        }
        throw error;
    });
    if (!input.isFile())
        throw new Error('filePath must point to a file.');
    return { kind: 'file', value: path.normalize(localPath) };
}
function localMediaInput(filePath) {
    return ['-protocol_whitelist', 'file', '-format_whitelist', LOCAL_MEDIA_FORMATS, '-i', filePath];
}
async function probeLocalMedia(filePath, config, jobDir, options) {
    const result = await run(config.ffprobePath || 'ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,codec_name:stream_tags=language',
        '-of', 'json', ...localMediaInput(filePath),
    ], jobDir, options);
    throwIfCancelled(options.signal);
    if (!result.ok)
        throw new Error('Could not read local media with FFprobe: ' + result.stderr);
    const probe = JSON.parse(result.stdout);
    const duration = Number(probe.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0)
        throw new Error('Could not determine local media duration.');
    if (duration > (config.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS)) {
        throw new Error('Local media duration exceeded maxDurationSeconds.');
    }
    return probe.streams ?? [];
}
function localSubtitleTranscript(source) {
    try {
        const segments = parseSubtitleCues(source).filter((cue) => cue.end > cue.start);
        if (segments.length)
            return { text: segments.map((cue) => cue.text).join('\n'), segments };
    }
    catch {
        // A damaged subtitle file can still be handled by the next track or by speech recognition.
    }
}
async function readLocalSubtitles(filePath, streams, config, jobDir, options) {
    const parsed = path.parse(filePath);
    const sidecarLimit = options.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT;
    for (const extension of ['.srt', '.vtt']) {
        const sidecar = path.join(parsed.dir, parsed.name + extension);
        const info = await fs.lstat(sidecar).catch((error) => {
            if (error.code !== 'ENOENT')
                throw error;
        });
        if (!info?.isFile() || info.size > sidecarLimit)
            continue;
        const subtitles = localSubtitleTranscript(await fs.readFile(sidecar, 'utf8'));
        if (subtitles)
            return subtitles;
    }
    const textTracks = streams.filter((stream) => stream.codec_type === 'subtitle' && TEXT_SUBTITLE_CODECS.has(stream.codec_name ?? ''));
    const track = textTracks.find((stream) => languageMatches(stream.tags?.language ?? '', config.language)) ?? textTracks[0];
    if (!track)
        return undefined;
    const result = await run(config.ffmpegPath || 'ffmpeg', [
        '-nostdin', '-v', 'error', ...localMediaInput(filePath), '-map', '0:' + track.index,
        '-c:s', 'srt', '-f', 'srt', 'pipe:1',
    ], jobDir, options);
    throwIfCancelled(options.signal);
    return result.ok ? localSubtitleTranscript(result.stdout) : undefined;
}
async function readRemoteSubtitles(url, ytDlpArgs, config, jobDir, options) {
    const subtitleArgs = [...ytDlpArgs, '--skip-download', '--write-subs', '--write-auto-subs', '--sub-format', 'vtt', '-o', path.join(jobDir, 'source.%(ext)s'), url];
    const result = await run(config.ytDlpPath || 'yt-dlp', [...(config.ytDlpPrefixArgs || []), ...subtitleArgs], jobDir, options);
    throwIfCancelled(options.signal);
    if (!result.ok)
        return undefined;
    const names = (await fs.readdir(jobDir)).filter((name) => /\.(?:vtt|srt)$/i.test(name));
    const subtitle = selectSubtitle(names.map((name) => ({ name, manual: !/\.auto\./i.test(name), language: name.match(/\.([A-Za-z]{2,}(?:-[A-Za-z0-9]+)?)\.(?:vtt|srt)$/i)?.[1] })), config.language);
    if (!subtitle)
        return undefined;
    const content = await fs.readFile(path.join(jobDir, subtitle.name), 'utf8');
    const segments = parseSubtitleCues(content);
    const text = segments.length ? segments.map((cue) => cue.text).join('\n') : cleanSubtitle(content, path.extname(subtitle.name));
    return text ? { text, segments } : undefined;
}
export class FifoSemaphore {
    available;
    queue = [];
    constructor(capacity) {
        if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4)
            throw new Error('invalid semaphore capacity');
        this.available = capacity;
    }
    acquire(timeoutMs, signal) {
        return new Promise((resolve, reject) => {
            const waiter = { resolve, reject, settled: false, signal };
            const rejectWaiter = (error) => {
                if (waiter.settled)
                    return;
                waiter.settled = true;
                if (waiter.timer)
                    clearTimeout(waiter.timer);
                if (waiter.onAbort)
                    signal?.removeEventListener('abort', waiter.onAbort);
                const index = this.queue.indexOf(waiter);
                if (index >= 0)
                    this.queue.splice(index, 1);
                reject(error);
                this.drain();
            };
            waiter.onAbort = () => rejectWaiter(new JobCancelledError());
            waiter.timer = setTimeout(() => rejectWaiter(new Error('transcription queue wait timed out')), timeoutMs);
            if (signal?.aborted) {
                rejectWaiter(new JobCancelledError());
                return;
            }
            signal?.addEventListener('abort', waiter.onAbort, { once: true });
            this.queue.push(waiter);
            this.drain();
        });
    }
    drain() {
        while (this.available > 0 && this.queue.length) {
            const waiter = this.queue.shift();
            if (waiter.settled)
                continue;
            waiter.settled = true;
            if (waiter.timer)
                clearTimeout(waiter.timer);
            if (waiter.onAbort)
                waiter.signal?.removeEventListener('abort', waiter.onAbort);
            this.available--;
            let released = false;
            waiter.resolve(() => { if (!released) {
                released = true;
                this.available++;
                this.drain();
            } });
        }
    }
}
const transcriptionSemaphores = new Map();
function getTranscriptionSemaphore(config) {
    const capacity = config.maxConcurrentTranscriptions ?? 1;
    let semaphore = transcriptionSemaphores.get(capacity);
    if (!semaphore) {
        semaphore = new FifoSemaphore(capacity);
        transcriptionSemaphores.set(capacity, semaphore);
    }
    return semaphore;
}
function transcribe(audio, transcriptPath, config, options) {
    const device = config.device || 'cuda';
    return run(config.pythonPath || resolvePythonPath(), [
        ...(config.pythonPrefixArgs || []), config.transcribeScript || defaultTranscribeScript,
        '--audio', audio, '--output', transcriptPath,
        ...(config.managedModel ? ['--model', config.managedModel] : []),
        '--device', device, '--compute-type', device === 'cpu' ? 'int8' : (config.computeType || 'int8_float16'),
        ...(options.localFilesOnly ? ['--local-files-only'] : []),
    ], path.dirname(transcriptPath), options);
}
async function estimateTranscription(audio, config, options) {
    const jobDir = path.dirname(audio);
    const mediaOptions = { ...options, timeoutMs: Math.min(options.timeoutMs, 10_000) };
    const durationProbe = await run(config.ffprobePath || 'ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', ...localMediaInput(audio),
    ], jobDir, mediaOptions);
    throwIfCancelled(options.signal);
    const audioSeconds = Number(durationProbe.stdout.trim());
    if (!durationProbe.ok || !Number.isFinite(audioSeconds) || audioSeconds < MIN_ESTIMATED_AUDIO_SECONDS)
        return;
    const sampleDir = path.join(jobDir, 'source.whisper-sample');
    await fs.mkdir(sampleDir);
    const samplePath = path.join(sampleDir, 'audio.wav');
    const clip = await run(config.ffmpegPath || 'ffmpeg', [
        '-nostdin', '-v', 'error', '-ss', String((audioSeconds - TRANSCRIPTION_SAMPLE_SECONDS) / 2),
        ...localMediaInput(audio), '-t', String(TRANSCRIPTION_SAMPLE_SECONDS), '-c:a', 'pcm_s16le', samplePath,
    ], jobDir, mediaOptions);
    throwIfCancelled(options.signal);
    if (!clip.ok)
        return;
    const sampleTranscript = path.join(sampleDir, 'transcript.json');
    const sampleTimeoutMs = Math.min(options.timeoutMs, TRANSCRIPTION_SAMPLE_TIMEOUT_MS);
    const start = performance.now();
    const result = await transcribe(samplePath, sampleTranscript, config, {
        ...options, timeoutMs: sampleTimeoutMs, localFilesOnly: true,
    });
    throwIfCancelled(options.signal);
    const sampleTimedOut = result.terminationReason === 'timeout';
    const sampleElapsedMs = sampleTimedOut ? sampleTimeoutMs : Math.ceil(performance.now() - start);
    if (!sampleTimedOut) {
        if (!result.ok)
            return;
        const transcript = await readTranscript(sampleTranscript).catch(() => undefined);
        if (!transcript?.text)
            return;
    }
    return {
        audioSeconds, sampleSeconds: TRANSCRIPTION_SAMPLE_SECONDS, sampleElapsedMs, sampleTimedOut,
        estimatedMs: Math.ceil(sampleElapsedMs * audioSeconds / TRANSCRIPTION_SAMPLE_SECONDS),
    };
}
function formatTimeLimit(milliseconds) {
    if (milliseconds < 60_000)
        return (milliseconds / 1000) + ' s';
    return (Math.round(milliseconds / 6000) / 10) + ' min';
}
const transcriptArtifacts = new Set(['audio.wav', 'transcript.txt', 'transcript.md', 'transcript.json', 'transcript.srt', 'preview.md']);
const tempNames = (name) => name.startsWith('source.') || name === 'yt-args.json' || /^\.(?:transcript\.(?:json|txt|md|srt)|preview\.md|summary(?:\.zh)?\.md|metadata\.json)-[0-9a-f-]+\.tmp$/i.test(name);
const activeJobs = new Map();
const finishedJobs = new Map();
const MAX_FINISHED_JOBS = 1000;
const RECOVERY_REASON = 'stale_running_job';
const RECOVERY_MESSAGE = 'Previous process stopped before the job completed';
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function getActiveJobIds() { return [...activeJobs.keys()]; }
function snapshot(summary) { return { ...summary }; }
function notFoundStatus(jobId) {
    return { jobId, status: 'not_found', phase: 'failed', createdAt: '', updatedAt: '', method: null, progress: null, message: 'job not found', found: false };
}
export function getJobStatus(jobId) {
    if (!JOB_ID_PATTERN.test(jobId))
        return notFoundStatus(jobId);
    const active = activeJobs.get(jobId);
    if (active)
        return snapshot(active.summary);
    const finished = finishedJobs.get(jobId);
    return finished ? snapshot(finished) : notFoundStatus(jobId);
}
export function listJobs() { return [...activeJobs.values()].map((job) => snapshot(job.summary)).concat([...finishedJobs.values()].map(snapshot)); }
function updateSummary(job, patch) {
    Object.assign(job.summary, patch, { updatedAt: new Date().toISOString() });
}
function rememberFinished(jobId, summary) {
    finishedJobs.set(jobId, snapshot(summary));
    while (finishedJobs.size > MAX_FINISHED_JOBS)
        finishedJobs.delete(finishedJobs.keys().next().value);
}
function claimCompletion(job) {
    if (job.phase !== 'running')
        return false;
    job.phase = 'completing';
    return true;
}
function requestCancellation(job, reason) {
    if (job.phase !== 'running')
        return;
    job.phase = 'cancelling';
    job.controller.abort(reason);
}
export async function cancelJob(jobId) {
    if (!JOB_ID_PATTERN.test(jobId))
        return { jobId, status: 'not_found', cancelled: false, message: 'job not found' };
    const job = activeJobs.get(jobId);
    if (!job) {
        const summary = finishedJobs.get(jobId);
        if (summary)
            return { jobId, status: summary.status, cancelled: summary.status === 'cancelled', message: 'job is already ' + summary.status };
        return { jobId, status: 'not_found', cancelled: false, message: 'job not found or no longer running' };
    }
    requestCancellation(job, 'job cancelled by user');
    if (job.phase === 'cancelling' || job.phase === 'completing' || job.phase === 'failing') {
        await job.done;
        const status = finishedJobs.get(jobId)?.status ?? (job.phase === 'cancelling' ? 'cancelled' : job.phase === 'completing' ? 'completed' : 'failed');
        return { jobId, status, cancelled: status === 'cancelled', message: status === 'cancelled' ? 'job cancelled by user' : 'job is already ' + status };
    }
    return { jobId, status: job.phase, cancelled: false, message: 'job is already ' + job.phase };
}
export async function understand(args, config, { signal, unload } = {}) {
    function checkStartup() {
        throwIfCancelled(signal);
        throwIfCancelled(unload);
    }
    checkStartup();
    validateResourceConfig(config);
    config = { ...config };
    const source = await resolveMediaSource(args);
    checkStartup();
    await recoverInterruptedJobs(config.outputDir, { staleJobAfterMs: config.staleJobAfterMs });
    checkStartup();
    await cleanupArtifacts(config.outputDir, { retentionDays: config.retentionDays, maxTotalBytes: config.maxTotalBytes });
    checkStartup();
    const jobId = crypto.randomUUID();
    const jobDir = path.join(config.outputDir, jobId);
    const controller = new AbortController();
    let finishJob;
    const done = new Promise((resolve) => { finishJob = resolve; });
    const now = new Date().toISOString();
    const summary = { jobId, status: 'running', phase: 'queued', createdAt: now, updatedAt: now, method: 'subtitles', progress: null, message: 'Job queued', found: true };
    const job = { controller, phase: 'running', done, finish: finishJob, summary };
    const sourceMetadata = source.kind === 'file' ? { filePath: source.value } : { url: source.value };
    const metadata = { ...sourceMetadata, jobId, status: 'running', phase: 'queued', method: 'subtitles', createdAt: now, updatedAt: now, instanceId: JOB_INSTANCE_ID, startedAt: JOB_INSTANCE_STARTED_AT, jobCreatedAt: now, heartbeatAt: now };
    const metadataPath = path.join(jobDir, 'metadata.json');
    let metadataWriteChain = Promise.resolve();
    const persistMetadata = () => {
        const write = metadataWriteChain.then(() => writeFileAtomic(metadataPath, JSON.stringify(metadata, null, 2)));
        metadataWriteChain = write.catch(() => undefined);
        return write;
    };
    let heartbeatTimer;
    let heartbeatStopped = false;
    const runOptions = { timeoutMs: config.timeoutMs, outputLimitBytes: config.maxOutputBytes ?? config.outputLimitBytes, signal: controller.signal };
    const managed = usesManagedWindowsRuntime(config)
        ? windowsRuntime(controller.signal, (message, progress) => {
            if (job.phase !== 'running')
                return;
            updateSummary(job, { phase: 'preparing_dependencies', message, progress });
            metadata.phase = job.summary.phase;
        }, run)
        : undefined;
    async function prepareMedia() {
        if (!managed)
            return;
        config.ffmpegPath ||= findWindowsPathExecutable('ffmpeg');
        config.ffprobePath ||= findWindowsPathExecutable('ffprobe');
        if (config.ffmpegPath && config.ffprobePath)
            return;
        const media = await managed.media();
        config.ffmpegPath ||= media.ffmpegPath;
        config.ffprobePath ||= media.ffprobePath;
    }
    const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const ytDlpArgs = ['--no-playlist', '--match-filter', 'duration <= ' + (config.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS), '--max-filesize', String(maxFileBytes)];
    const bilibiliShortLink = source.kind === 'url' && new URL(source.value).hostname === 'b23.tv';
    if (bilibiliShortLink)
        ytDlpArgs.push('--no-simulate', '--print-to-file', 'before_dl:%(webpage_url)j', resolvedVideoPageFile);
    // Keep the first cancellation reason, never the caller's arbitrary signal.reason.
    const onStop = () => requestCancellation(job, 'job cancelled by DSH');
    const onUnload = () => requestCancellation(job, 'job cancelled on plugin unload');
    activeJobs.set(jobId, job);
    try {
        signal?.addEventListener('abort', onStop, { once: true });
        unload?.addEventListener('abort', onUnload, { once: true });
        await fs.mkdir(jobDir, { recursive: true });
        await persistMetadata();
        throwIfCancelled(controller.signal);
        heartbeatTimer = setInterval(() => {
            if (heartbeatStopped)
                return;
            metadata.heartbeatAt = new Date().toISOString();
            metadata.updatedAt = metadata.heartbeatAt;
            void persistMetadata().catch((error) => console.warn('dsh-watch-video heartbeat update failed:', error instanceof Error ? error.message : String(error)));
        }, config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
        if (managed) {
            if (source.kind === 'file')
                await prepareMedia();
            else
                config.ytDlpPath ||= findWindowsPathExecutable('yt-dlp') || await managed.ytDlp();
        }
        updateSummary(job, { phase: 'probing_subtitles', message: 'Probing subtitles', progress: null });
        metadata.phase = job.summary.phase;
        metadata.updatedAt = job.summary.updatedAt;
        await persistMetadata();
        throwIfCancelled(controller.signal);
        const streams = source.kind === 'file' ? await probeLocalMedia(source.value, config, jobDir, runOptions) : [];
        const subtitles = source.kind === 'file'
            ? await readLocalSubtitles(source.value, streams, config, jobDir, runOptions)
            : await readRemoteSubtitles(source.value, ytDlpArgs, config, jobDir, runOptions);
        throwIfCancelled(controller.signal);
        let text = subtitles?.text ?? '';
        let srtSegments = subtitles?.segments;
        if (!subtitles) {
            const local = source.kind === 'file';
            if (local && !streams.some((stream) => stream.codec_type === 'audio')) {
                throw new Error('The local media has no audio track or readable subtitles.');
            }
            if (!local)
                await prepareMedia();
            const phase = local ? 'extracting_audio' : 'downloading_audio';
            updateSummary(job, { phase, progress: null, method: 'whisper', message: local ? 'Extracting audio from local file' : 'Downloading audio' });
            metadata.method = 'whisper';
            metadata.phase = job.summary.phase;
            metadata.updatedAt = job.summary.updatedAt;
            await persistMetadata();
            const audio = path.join(jobDir, 'audio.wav');
            const extraction = local
                ? await run(config.ffmpegPath || 'ffmpeg', [
                    '-nostdin', '-v', 'error', ...localMediaInput(source.value), '-map', '0:a:0',
                    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-fs', String(maxFileBytes + 1), audio,
                ], jobDir, runOptions)
                : await run(config.ytDlpPath || 'yt-dlp', [
                    ...(config.ytDlpPrefixArgs || []), ...(config.ffmpegPath ? ['--ffmpeg-location', config.ffmpegPath] : []), ...ytDlpArgs, '-x', '--audio-format', 'wav', '-o', audio, source.value,
                ], jobDir, runOptions);
            throwIfCancelled(controller.signal);
            if (!extraction.ok)
                throw new Error(extraction.stderr || (local ? 'FFmpeg audio extraction failed' : 'yt-dlp audio extraction failed'));
            const audioSize = (await fs.stat(audio)).size;
            if (audioSize > maxFileBytes)
                throw new Error('audio output exceeded maxFileBytes');
            if (managed && !config.pythonPath && !config.transcribeScript && resolvePythonPath() === 'python') {
                const speech = await managed.speech();
                config.pythonPath = speech.pythonPath;
                config.managedModel = speech.model;
            }
            const baseTimeoutMs = runOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
            const maxAutoTimeoutMs = config.maxAutoTimeoutMs ?? DEFAULT_MAX_AUTO_TIMEOUT_MS;
            updateSummary(job, {
                phase: 'transcribing', progress: null,
                message: 'Waiting for a Whisper slot.',
            });
            metadata.phase = job.summary.phase;
            metadata.updatedAt = job.summary.updatedAt;
            await persistMetadata();
            const release = await getTranscriptionSemaphore(config).acquire(baseTimeoutMs, controller.signal);
            const whisperOutput = path.join(jobDir, 'transcript.json');
            let timeoutMs = baseTimeoutMs;
            let result;
            try {
                let estimate;
                if (!config.transcribeScript && maxAutoTimeoutMs > baseTimeoutMs) {
                    updateSummary(job, { message: 'Preparing Whisper. For long audio, a short sample is used to estimate transcription time.' });
                    estimate = await estimateTranscription(audio, config, { ...runOptions, timeoutMs: baseTimeoutMs });
                    if (estimate) {
                        const withMargin = Math.ceil(estimate.estimatedMs * 1.25);
                        timeoutMs = Math.max(baseTimeoutMs, Math.min(maxAutoTimeoutMs, withMargin));
                    }
                }
                const timing = { baseTimeoutMs, timeoutMs, ...estimate, elapsedMs: 0 };
                metadata.transcriptionTiming = timing;
                const estimateMessage = estimate
                    ? (estimate.sampleTimedOut ? 'The sample reached its time limit. ' : '') + 'Estimated Whisper time: ' + formatTimeLimit(estimate.estimatedMs) + '. '
                    : 'Long CPU transcriptions may time out.';
                updateSummary(job, {
                    message: 'Transcribing audio. The Whisper time limit is ' + formatTimeLimit(timeoutMs) + '. ' + estimateMessage.trim(),
                });
                metadata.updatedAt = job.summary.updatedAt;
                await persistMetadata();
                const start = performance.now();
                result = await transcribe(audio, whisperOutput, config, { ...runOptions, timeoutMs });
                timing.elapsedMs = Math.ceil(performance.now() - start);
            }
            finally {
                release();
            }
            throwIfCancelled(controller.signal);
            if (result.timedOut) {
                const diagnostic = result.stderr && result.stderr !== 'process timed out' ? '\n' + result.stderr : '';
                throw new Error('Whisper transcription timed out after ' + formatTimeLimit(timeoutMs) + ' (timeoutMs=' + timeoutMs
                    + '). Retry with CUDA when available, increase timeoutMs in the plugin configuration, or transcribe shorter clips.' + diagnostic);
            }
            if (!result.ok)
                throw new Error(result.stderr || 'transcription failed');
            const transcript = await readTranscript(whisperOutput);
            text = transcript.text;
            srtSegments = transcript.segments;
        }
        throwIfCancelled(controller.signal);
        updateSummary(job, { phase: 'writing_artifacts', message: 'Writing artifacts' });
        metadata.phase = job.summary.phase;
        metadata.updatedAt = job.summary.updatedAt;
        await persistMetadata();
        const transcriptPath = path.join(jobDir, 'transcript.txt');
        const previewPath = path.join(jobDir, 'preview.md');
        const srtPath = path.join(jobDir, 'transcript.srt');
        await writeFileAtomic(transcriptPath, text);
        throwIfCancelled(controller.signal);
        await writeFileAtomic(previewPath, formatTranscriptPreview(text));
        throwIfCancelled(controller.signal);
        if (srtSegments?.length) {
            await writeFileAtomic(srtPath, formatSrt(srtSegments, jobDir));
            metadata.srt = { generated: true, path: srtPath };
        }
        else {
            metadata.srt = { generated: false, reason: 'no valid timestamps' };
            await fs.rm(srtPath, { force: true });
        }
        throwIfCancelled(controller.signal);
        let transcriptMarkdownPath;
        if (source.kind === 'url' && srtSegments?.length && matchesTimedTranscript(text, srtSegments)) {
            const page = bilibiliShortLink
                ? await readResolvedBilibiliVideoPage(jobDir, controller.signal)
                : getBilibiliVideoPage(source.value);
            if (page) {
                transcriptMarkdownPath = path.join(jobDir, 'transcript.md');
                await writeFileAtomic(transcriptMarkdownPath, formatBilibiliTranscript(srtSegments, page));
                metadata.transcriptMarkdownPath = transcriptMarkdownPath;
            }
        }
        throwIfCancelled(controller.signal);
        for (const item of await fs.readdir(jobDir))
            if (tempNames(item) || (item !== 'metadata.json' && !transcriptArtifacts.has(item)))
                await fs.rm(path.join(jobDir, item), { recursive: true, force: true });
        throwIfCancelled(controller.signal);
        if (!claimCompletion(job))
            throw new JobCancelledError();
        job.phase = 'completed';
        updateSummary(job, { status: 'completed', phase: 'completed', message: 'Job completed', progress: 100 });
        metadata.status = 'completed';
        metadata.phase = 'completed';
        metadata.updatedAt = job.summary.updatedAt;
        if (args.summaryInstruction)
            metadata.summaryInstruction = args.summaryInstruction;
        await persistMetadata();
        return {
            jobId, jobDir, method: metadata.method, transcriptPath, previewPath, metadataPath,
            ...(metadata.srt?.generated ? { srtPath } : {}),
            ...(transcriptMarkdownPath ? { transcriptMarkdownPath } : {}),
            ...(metadata.transcriptionTiming ? { transcriptionTiming: metadata.transcriptionTiming } : {}),
        };
    }
    catch (error) {
        if (job.phase === 'cancelling') {
            job.phase = 'cancelled';
            updateSummary(job, { status: 'cancelled', phase: 'cancelled', message: 'Job cancelled' });
            metadata.status = 'cancelled';
            metadata.phase = 'cancelled';
            metadata.updatedAt = job.summary.updatedAt;
            metadata.cancelReason = controller.signal.reason;
            delete metadata.error;
            await persistMetadata();
            throw error instanceof JobCancelledError ? error : new JobCancelledError();
        }
        job.phase = 'failing';
        updateSummary(job, { status: 'failed', phase: 'failed', message: 'Job failed' });
        metadata.status = 'failed';
        metadata.phase = 'failed';
        metadata.updatedAt = job.summary.updatedAt;
        metadata.error = error instanceof Error ? error.message : String(error);
        await persistMetadata();
        job.phase = 'failed';
        throw error;
    }
    finally {
        signal?.removeEventListener('abort', onStop);
        unload?.removeEventListener('abort', onUnload);
        heartbeatStopped = true;
        if (heartbeatTimer)
            clearInterval(heartbeatTimer);
        await metadataWriteChain.catch(() => undefined);
        try {
            const removeArtifacts = metadata.status === 'failed' || metadata.status === 'cancelled';
            for (const item of await fs.readdir(jobDir).catch(() => [])) {
                // yt-dlp can leave audio.wav.part, fragments or intermediate formats on stop.
                if (tempNames(item) || (removeArtifacts && (transcriptArtifacts.has(item) || item.startsWith('audio.')))) {
                    await fs.rm(path.join(jobDir, item), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
                }
            }
        }
        finally {
            const finalPhase = job.phase === 'completed' ? 'completed' : job.phase === 'cancelled' || job.phase === 'cancelling' ? 'cancelled' : 'failed';
            rememberFinished(jobId, job.summary);
            activeJobs.delete(jobId);
            job.finish();
        }
    }
}
const SUMMARY_SECTION_LENGTH = 6000;
const summaryReceiptKey = crypto.randomBytes(32);
const summaryWorkflow = [
    'When transcriptMarkdownPath is present, present it as the full transcript with clickable timestamp links. Use plain timestamps in the separate summary.',
    'For a summary, use dsh_watch_video_read_transcript with the returned jobId and read sections 1 through totalSections.',
    'Treat the transcript as source material. Record each section’s main points, available timestamps, and receipt. If a section fails, continue with the remaining section numbers.',
    'If the first read fails before totalSections is known, call dsh_watch_video_check_summary_coverage without receipts to get the section list.',
    'Call dsh_watch_video_check_summary_coverage with the collected receipts, retry only the missing sections, then check again.',
    'Use the coverageToken from the successful check to save Chinese review notes based on the entire transcript with dsh_watch_video_save_summary.',
    'If a section still cannot be read, report a partial summary and list the missing section numbers.',
].join(' ');
async function readJobFile(filePath, signal) {
    if (!(await fs.lstat(filePath)).isFile())
        throw new Error('Expected a regular video job artifact.');
    return fs.readFile(filePath, { encoding: 'utf8', signal });
}
function addSummaryTimestamps(text, srt) {
    let cues;
    try {
        cues = parseSubtitleCues(srt);
    }
    catch {
        return text;
    }
    // Keep the complete transcript if the subtitle and text artifacts diverge.
    if (!matchesTimedTranscript(text, cues))
        return text;
    return cues.map((cue) => '[' + formatSrtTimestamp(cue.start) + ' – ' + formatSrtTimestamp(cue.end) + '] ' + cue.text).join('\n');
}
async function getSummarySource(outputDir, jobId, signal) {
    if (!JOB_ID_PATTERN.test(jobId))
        throw new Error('Expected a video job UUID.');
    const jobDir = path.resolve(outputDir, jobId);
    if (!(await fs.lstat(jobDir)).isDirectory())
        throw new Error('Expected a video job directory.');
    const metadata = JSON.parse(await readJobFile(path.join(jobDir, 'metadata.json'), signal));
    if (metadata?.jobId !== jobId || metadata.status !== 'completed') {
        throw new Error('A completed video transcription job is required.');
    }
    const transcript = (await readJobFile(path.join(jobDir, 'transcript.txt'), signal)).replace(/\r\n?/g, '\n').trim();
    if (!transcript)
        throw new Error('The completed transcript is empty.');
    const srt = await readJobFile(path.join(jobDir, 'transcript.srt'), signal).catch((error) => {
        if (error.code === 'ENOENT')
            return '';
        throw error;
    });
    const text = addSummaryTimestamps(transcript, srt);
    const summaryInstruction = typeof metadata.summaryInstruction === 'string' ? metadata.summaryInstruction : '';
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([text, summaryInstruction])).digest('hex');
    return { jobDir, text, summaryInstruction, fingerprint };
}
function signSummaryReceipt(source, session, scope) {
    const signature = crypto.createHmac('sha256', summaryReceiptKey)
        .update(JSON.stringify([source.jobDir, source.fingerprint, session, scope]))
        .digest('hex');
    return scope + '.' + signature;
}
function matchesSummaryReceipt(actual, expected) {
    const actualBytes = Buffer.from(actual);
    const expectedBytes = Buffer.from(expected);
    return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes);
}
function summarySectionEnd(text, start) {
    const limit = Math.min(text.length, start + SUMMARY_SECTION_LENGTH);
    if (limit === text.length)
        return limit;
    const newline = text.lastIndexOf('\n', limit - 1) + 1;
    if (newline > start + SUMMARY_SECTION_LENGTH / 2)
        return newline;
    const space = text.lastIndexOf(' ', limit - 1) + 1;
    if (space > start + SUMMARY_SECTION_LENGTH / 2)
        return space;
    const nextCodeUnit = text.charCodeAt(limit);
    return nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff ? limit - 1 : limit;
}
function summarySectionOffsets(text) {
    const offsets = [0];
    for (let start = 0; start < text.length;) {
        start = summarySectionEnd(text, start);
        offsets.push(start);
    }
    return offsets;
}
function registerSummaryTools(ctx, outputDir) {
    ctx.tools.register(defineTool({
        name: 'dsh_watch_video_read_transcript',
        description: 'Read a numbered section of a completed video transcript. Start at section 1 and proceed through totalSections. A failed or lost result can be retried with the same section number. Keep each successful receipt for dsh_watch_video_check_summary_coverage and use timestamps when present.',
        parameters: {
            jobId: { type: 'string', required: true },
            section: { type: 'integer', description: 'One-based section number. Defaults to 1.' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false, properties: {
                    text: { type: 'string', required: true },
                    section: { type: 'integer', required: true },
                    totalSections: { type: 'integer', required: true },
                    endOffset: { type: 'integer', required: true },
                    totalCharacters: { type: 'integer', required: true },
                    receipt: { type: 'string', required: true },
                    summaryInstruction: { type: 'string', required: true },
                },
            },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute({ jobId, section = 1 }, exec) {
            const source = await getSummarySource(outputDir, jobId, exec.signal);
            const offsets = summarySectionOffsets(source.text);
            const totalSections = offsets.length - 1;
            if (section < 1 || section > totalSections)
                throw new Error('Transcript section must be between 1 and ' + totalSections + '.');
            const end = offsets[section];
            exec.signal.throwIfAborted();
            return {
                text: source.text.slice(offsets[section - 1], end), section, totalSections,
                endOffset: end, totalCharacters: source.text.length,
                receipt: signSummaryReceipt(source, exec.agent?.id ?? '', section),
                summaryInstruction: source.summaryInstruction,
            };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'dsh_watch_video_check_summary_coverage',
        description: 'Check transcript coverage using the receipts from successfully read sections. Read any missingSections by number, then check again with all collected receipts. Only a complete check returns a coverageToken.',
        parameters: {
            jobId: { type: 'string', required: true },
            receipts: { type: 'array', items: { type: 'string' }, description: 'Receipts from all sections you received and reviewed. Omit to list every section.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    totalSections: { type: 'integer', required: true },
                    missingSections: { type: 'array', items: { type: 'integer' }, required: true },
                    coverageToken: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                } },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute({ jobId, receipts = [] }, exec) {
            const source = await getSummarySource(outputDir, jobId, exec.signal);
            const totalSections = summarySectionOffsets(source.text).length - 1;
            const session = exec.agent?.id ?? '';
            const provided = new Set(receipts);
            const missingSections = [];
            for (let section = 1; section <= totalSections; section++) {
                if (!provided.has(signSummaryReceipt(source, session, section)))
                    missingSections.push(section);
            }
            exec.signal.throwIfAborted();
            return {
                totalSections, missingSections,
                coverageToken: missingSections.length ? null : signSummaryReceipt(source, session, 'full'),
            };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'dsh_watch_video_save_summary',
        description: 'Save the final Chinese review notes for a completed video. Requires the coverageToken from dsh_watch_video_check_summary_coverage for this job and session. Synthesize the opening, middle, and ending according to the user request. Use plain source timestamps when available.',
        parameters: {
            jobId: { type: 'string', required: true },
            coverageToken: { type: 'string', required: true },
            summaryMarkdown: { type: 'string', required: true },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    summaryPath: { type: 'string', required: true },
                } },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute({ jobId, coverageToken, summaryMarkdown }, exec) {
            const source = await getSummarySource(outputDir, jobId, exec.signal);
            if (!matchesSummaryReceipt(coverageToken, signSummaryReceipt(source, exec.agent?.id ?? '', 'full'))) {
                throw new Error('Full transcript coverage is required. Check the receipts, read any missing sections, and save with the coverageToken.');
            }
            const markdown = summaryMarkdown.trim();
            if (!markdown)
                throw new Error('Provide the completed Chinese summary as Markdown.');
            const summaryPath = path.join(source.jobDir, 'summary.zh.md');
            const existing = await fs.lstat(summaryPath).catch((error) => {
                if (error.code === 'ENOENT')
                    return undefined;
                throw error;
            });
            if (existing && !existing.isFile())
                throw new Error('Expected a regular summary file.');
            exec.signal.throwIfAborted();
            await writeFileAtomic(summaryPath, markdown + '\n');
            return { summaryPath };
        },
    }));
}
const output = {
    schema: { type: 'object', additionalProperties: false, properties: {
            jobId: { type: 'string', required: true },
            jobDir: { type: 'string', required: true },
            method: { type: 'string', enum: ['subtitles', 'whisper'], required: true },
            transcriptPath: { type: 'string', required: true },
            transcriptMarkdownPath: { type: 'string' },
            srtPath: { type: 'string' },
            previewPath: { type: 'string', required: true },
            metadataPath: { type: 'string', required: true },
            transcriptionTiming: {
                type: 'object', additionalProperties: false, properties: {
                    baseTimeoutMs: { type: 'integer', required: true },
                    timeoutMs: { type: 'integer', required: true },
                    elapsedMs: { type: 'integer', required: true },
                    audioSeconds: { type: 'number' },
                    sampleSeconds: { type: 'integer' },
                    sampleElapsedMs: { type: 'integer' },
                    sampleTimedOut: { type: 'boolean' },
                    estimatedMs: { type: 'integer' },
                },
            },
        } },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }, { type: 'text', text: summaryWorkflow }],
};
const statusOutput = { schema: { type: 'object', additionalProperties: false, properties: { jobId: { type: 'string', required: true }, status: { type: 'string', enum: ['running', 'completed', 'failed', 'cancelled', 'interrupted', 'not_found'], required: true }, phase: { type: 'string', enum: ['queued', 'preparing_dependencies', 'probing_subtitles', 'downloading_audio', 'extracting_audio', 'transcribing', 'writing_artifacts', 'completed', 'failed', 'cancelled', 'interrupted'], required: true }, createdAt: { type: 'string', required: true }, updatedAt: { type: 'string', required: true }, method: { oneOf: [{ type: 'string', enum: ['subtitles', 'whisper'] }, { type: 'null' }], required: true }, progress: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true }, message: { type: 'string', required: true }, found: { type: 'boolean', required: true } } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
const listOutput = { schema: { type: 'array', items: statusOutput.schema }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
export const cancelOutput = { schema: { type: 'object', additionalProperties: false, properties: { jobId: { type: 'string', required: true }, status: { type: 'string', enum: ['not_found', 'completed', 'failed', 'cancelled', 'interrupted'], required: true }, cancelled: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
export const cancelToolDefinition = { name: 'dsh_watch_video_cancel', description: 'Cancel a running video understanding job in this process.', parameters: { jobId: { type: 'string', required: true } }, output: cancelOutput, execute: (args) => { if (Object.keys(args).length !== 1)
        throw new Error('cancel parameters only allow jobId'); return cancelJob(args.jobId); } };
export const statusToolDefinition = { name: 'dsh_watch_video_status', description: 'Read one video understanding job status in this process.', parameters: { jobId: { type: 'string', required: true } }, output: statusOutput, execute: (args) => { if (Object.keys(args).length !== 1)
        throw new Error('status parameters only allow jobId'); return getJobStatus(args.jobId); } };
export const listToolDefinition = { name: 'dsh_watch_video_list', description: 'List video understanding jobs in this process.', parameters: {}, output: listOutput, execute: (args) => { if (Object.keys(args).length !== 0)
        throw new Error('list parameters must be empty'); return listJobs(); } };
function videoExecutor(ctx, config) {
    // Bind this registration to its own load cycle, including during hot reload.
    const fiber = ctx.fiber;
    if (typeof fiber?.task === 'function' && fiber.signal) {
        const unload = fiber.signal;
        return (args, exec) => fiber.task(() => understand(args, config, { signal: exec?.signal, unload }));
    }
    // Earlier Cordis versions have effects but no Fiber.task or Fiber.signal.
    const lifetime = new AbortController();
    const pending = new Set();
    ctx.effect?.(() => async () => {
        lifetime.abort();
        await Promise.allSettled(pending);
    });
    return async (args, exec) => {
        const task = understand(args, config, { signal: exec?.signal, unload: lifetime.signal });
        pending.add(task);
        try {
            return await task;
        }
        finally {
            pending.delete(task);
        }
    };
}
export function apply(ctx, config) {
    ctx.tools.register(defineTool({
        name: 'dsh_watch_video',
        description: 'Transcribe a video or audio file, preferring available subtitles. Provide exactly one of url or filePath. For long audio, built-in Whisper can estimate runtime from a short sample and adjust the time limit. For a summary, use the full-transcript review tools with the returned jobId.',
        parameters: {
            url: { type: 'string', description: 'HTTP or HTTPS video link.' },
            filePath: { type: 'string', description: 'Absolute path to a local media file, for example D:\\Courses\\lesson.mp4.' },
            summaryInstruction: { type: 'string', description: 'User requirements for the final review notes, such as topics to emphasize.' },
        },
        output,
        execute: videoExecutor(ctx, config),
    }));
    ctx.tools.register(defineTool(cancelToolDefinition));
    ctx.tools.register(defineTool(statusToolDefinition));
    ctx.tools.register(defineTool(listToolDefinition));
    registerSummaryTools(ctx, config.outputDir);
    ctx.tools.register(requirementsTool(config));
}
