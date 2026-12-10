import { createHash } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
const yt = {
    name: 'yt-dlp.exe', url: 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe',
    bytes: 23634477, sha256: 'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5',
};
const ff = {
    name: 'ffmpeg.zip', url: 'https://github.com/GyanD/codexffmpeg/releases/download/8.0.1/ffmpeg-8.0.1-essentials_build.zip',
    bytes: 106259850, sha256: 'e2aaeaa0fdbc397d4794828086424d4aaa2102cef1fb6874f6ffd29c0b88b673',
};
const python = {
    name: 'python.zip', url: 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',
    bytes: 11133606, sha256: '4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3',
};
const pip = {
    name: 'pip.whl', url: 'https://files.pythonhosted.org/packages/44/3c/d717024885424591d5376220b5e836c2d5293ce2011523c9de23ff7bf068/pip-25.3-py3-none-any.whl',
    bytes: 1778622, sha256: '9655943313a94722b7774661c21049070f6bbb0a1516bf02f7c8d5d9201514cd',
};
const modelRevision = 'edaa852ec7e145841d8ffdb056a99866b5f0a478';
const modelFiles = [
    ['config.json', 2394, 'a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9'],
    ['preprocessor_config.json', 340, '7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711'],
    ['tokenizer.json', 2480617, '6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca'],
    ['vocabulary.json', 1068114, 'c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1'],
    ['model.bin', 3087284237, '69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1'],
];
const wheels = fileURLToPath(new URL('../scripts/windows-x64-requirements.txt', import.meta.url));
const installing = new Set();
const ytComponent = 'yt-dlp-2026.12.06';
const mediaComponent = 'ffmpeg-8.0.1';
const mediaBin = path.join('ffmpeg-8.0.1-essentials_build', 'bin');
const modelComponent = 'large-v3-' + modelRevision;
export const managedModelDownloadBytes = modelFiles.reduce((total, [, bytes]) => total + bytes, 0);
function runtimeRoot() {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'dsh-watch-video', 'runtime');
}
async function pythonComponent() {
    const lock = createHash('sha256').update(await fs.readFile(wheels)).digest('hex').slice(0, 16);
    return 'python-3.12.10-' + lock;
}
export async function inspectWindowsRuntimeCache() {
    const root = runtimeRoot();
    const model = path.join(root, modelComponent);
    const modelCached = (await Promise.all(modelFiles.map(async ([name, bytes]) => {
        const file = await fs.stat(path.join(model, name)).catch(() => undefined);
        return file?.isFile() === true && file.size === bytes;
    }))).every(Boolean);
    return {
        root, modelCached,
        ytDlpPath: path.join(root, ytComponent, yt.name),
        ffmpegPath: path.join(root, mediaComponent, mediaBin, 'ffmpeg.exe'),
        ffprobePath: path.join(root, mediaComponent, mediaBin, 'ffprobe.exe'),
        pythonPath: path.join(root, await pythonComponent(), 'python.exe'),
    };
}
export async function downloadAsset(asset, dir, signal, report) {
    const timeout = AbortSignal.timeout(60 * 60 * 1000);
    const stop = AbortSignal.any([signal, timeout]);
    const label = '正在下载 ' + asset.name;
    report(label, 0);
    const response = await fetch(asset.url, { signal: stop });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(asset.name + ' download returned HTTP ' + response.status);
    }
    const file = path.join(dir, asset.name);
    const hash = createHash('sha256');
    let received = 0;
    let lastPercent = 0;
    await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) {
            received += chunk.length;
            if (received > asset.bytes)
                throw new Error(asset.name + ' exceeds expected size');
            hash.update(chunk);
            const percent = Math.floor(100 * received / asset.bytes);
            if (percent !== lastPercent) {
                report(label, percent);
                lastPercent = percent;
            }
            yield chunk;
        }
    }, createWriteStream(file, { flags: 'wx' }), { signal: stop });
    if (received !== asset.bytes || hash.digest('hex') !== asset.sha256)
        throw new Error(asset.name + ' failed integrity check');
    return file;
}
// Only publish a complete component. Independent Harness processes may race to rename.
export async function cachedComponent(root, key, signal, report, install) {
    const dest = path.join(root, key);
    if (installing.has(dest))
        report('正在等待 ' + key, null);
    while (installing.has(dest))
        await delay(250, undefined, { signal });
    signal.throwIfAborted();
    installing.add(dest);
    let stage;
    try {
        if (await fs.stat(dest).then(s => s.isDirectory(), e => { if (e.code === 'ENOENT')
            return false; throw e; }))
            return dest;
        await fs.mkdir(root, { recursive: true });
        stage = await fs.mkdtemp(path.join(root, '.prepare-' + key + '-'));
        await install(stage);
        signal.throwIfAborted();
        try {
            await fs.rename(stage, dest);
        }
        catch (error) {
            if (!(await fs.stat(dest).catch(() => undefined))?.isDirectory())
                throw error;
        }
        return dest;
    }
    finally {
        try {
            if (stage)
                await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
        }
        finally {
            installing.delete(dest);
        }
    }
}
export function windowsRuntime(signal, report, run) {
    const root = runtimeRoot();
    const cache = (key, prepare) => cachedComponent(root, key, signal, report, prepare);
    const download = (asset, dir) => downloadAsset(asset, dir, signal, report);
    async function command(file, args, cwd) {
        const result = await run(file, args, cwd, { signal, timeoutMs: 30 * 60 * 1000 });
        signal.throwIfAborted();
        if (!result.ok)
            throw new Error('Dependency setup failed (' + path.basename(file) + '): ' + result.stderr.slice(-1200));
    }
    async function unzip(asset, dir) {
        const zip = await download(asset, dir);
        report('正在解压 ' + asset.name, null);
        await command(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip], dir);
        await fs.unlink(zip);
    }
    return {
        async ytDlp() {
            const dir = await cache(ytComponent, async (dir) => { await download(yt, dir); });
            return path.join(dir, yt.name);
        },
        async media() {
            const dir = await cache(mediaComponent, async (dir) => {
                await unzip(ff, dir);
                await fs.access(path.join(dir, mediaBin, 'ffprobe.exe'));
                await fs.access(path.join(dir, mediaBin, 'ffmpeg.exe'));
            });
            return { ffmpegPath: path.join(dir, mediaBin, 'ffmpeg.exe'), ffprobePath: path.join(dir, mediaBin, 'ffprobe.exe') };
        },
        async speech() {
            const dir = await cache(await pythonComponent(), async (dir) => {
                await unzip(python, dir);
                await download(pip, dir);
                const exe = path.join(dir, 'python.exe');
                const packages = path.join(dir, 'Lib', 'site-packages');
                await fs.writeFile(path.join(dir, 'python312._pth'), 'python312.zip\n.\nLib/site-packages\nimport site\n');
                report('正在安装语音转写组件', null);
                const bootstrap = "import sys; sys.path.insert(0,sys.argv.pop(1)); from pip._internal.cli.main import main; sys.exit(main())";
                await command(exe, ['-c', bootstrap, path.join(dir, pip.name), '--isolated', '--disable-pip-version-check', 'install',
                    '--index-url', 'https://pypi.org/simple', '--only-binary=:all:', '--require-hashes', '--no-deps', '--no-compile',
                    '--target', packages, '-r', wheels], dir);
                // Native extensions need the VC runtime even on machines without a global redistributable.
                for (const name of await fs.readdir(path.join(packages, 'Scripts'))) {
                    if (name.endsWith('.dll'))
                        await fs.copyFile(path.join(packages, 'Scripts', name), path.join(dir, name));
                }
                await command(exe, ['-c', 'from faster_whisper import WhisperModel'], dir);
                await fs.unlink(path.join(dir, pip.name));
            });
            const model = await cache(modelComponent, async (stage) => {
                for (const [name, bytes, sha256] of modelFiles) {
                    const url = 'https://huggingface.co/Systran/faster-whisper-large-v3/resolve/' + modelRevision + '/' + name;
                    await download({ name, bytes, sha256, url }, stage);
                }
            });
            return { pythonPath: path.join(dir, 'python.exe'), model };
        },
    };
}
