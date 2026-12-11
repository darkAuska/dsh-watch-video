import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const indexPath = process.argv[2];
if (!indexPath) throw new Error('Provide the path to index.json.');

const { name, version, engines, dsh, repository } = JSON.parse(readFileSync('package.json', 'utf8'));
const number = '(?:0|[1-9]\\d*)';
const prerelease = `(?:${number}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`;
const semver = new RegExp(`^${number}\\.${number}\\.${number}(?:-${prerelease}(?:\\.${prerelease})*)?$`);
if (!semver.test(version) || !dsh?.bundle || !engines?.dsh) {
  throw new Error('The package must declare a valid version, a Harness bundle and its Harness compatibility.');
}

const url = repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
const [commit, timestamp] = execFileSync('git', ['show', '-s', '--format=%H%n%ct', 'HEAD'], { encoding: 'utf8' })
  .trim().split('\n');

let versions = [];
try {
  const previous = JSON.parse(readFileSync(indexPath, 'utf8'));
  versions = previous.plugins.find(plugin => plugin.name === name)?.versions ?? [];
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

if (versions.some(entry => entry.version === version)) {
  console.log(`${name}@${version} is already in the index. Bump the package version to publish an update.`);
} else {
  const index = {
    format: 1,
    title: { en: 'Watch Video for DeepSeek Harness', zh: 'DeepSeek Harness 视频插件' },
    plugins: [{
      name,
      title: { en: 'Watch Video', zh: '视频转录与笔记' },
      description: {
        en: 'Transcribe web videos and local media, and save review notes.',
        zh: '转录网页视频和本地媒体，生成带时间戳的字幕和复习笔记。',
      },
      author: 'darkAuska',
      homepage: url,
      repository: { url },
      versions: [{ version, publishTimestamp: Number(timestamp), source: { type: 'git', url, commit }, engines: { dsh: engines.dsh } }, ...versions],
    }],
  };
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  console.log(`Added ${name}@${version} (${commit}) to the index.`);
}
