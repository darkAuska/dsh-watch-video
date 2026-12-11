import { appendFileSync, readFileSync } from 'node:fs';

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'));
const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
  headers: { Accept: 'application/vnd.npm.install-v1+json', 'Cache-Control': 'no-cache' },
  signal: AbortSignal.timeout(15_000),
});

let action;
if (response.status === 404) {
  console.log(`${name} needs its first publish from the owner's npm account. Preparing the tarball.`);
  action = 'bootstrap';
} else {
  if (!response.ok) throw new Error(`npm returned HTTP ${response.status} for ${name}.`);
  const { versions } = await response.json();
  if (Object.hasOwn(versions, version)) {
    console.log(`${name}@${version} is already on npm.`);
    action = 'skip';
  } else {
    console.log(`${name}@${version} is ready for trusted publishing.`);
    action = 'publish';
  }
}

appendFileSync(process.env.GITHUB_OUTPUT, `action=${action}\nversion=${version}\n`);
