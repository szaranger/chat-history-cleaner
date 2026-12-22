import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const homepage = 'https://szaranger.github.io/chat-history-cleaner/';
const pagesApi = 'repos/szaranger/chat-history-cleaner/pages';

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!fs.existsSync(path.join(root, 'docs', 'index.html'))) {
  fail('docs/index.html is missing.');
}

const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== 'main') {
  fail(`Publish the website from main. Current branch is ${branch}.`);
}

const dirtyDocs = run('git', ['status', '--porcelain', '--', 'docs']);
if (dirtyDocs) {
  fail('Commit docs/ changes before publishing the website.');
}

const head = run('git', ['rev-parse', 'HEAD']);
console.log(`Pushing ${head.slice(0, 7)} to origin/main...`);
execFileSync('git', ['push', 'origin', 'main'], { cwd: root, stdio: 'inherit' });

let built = false;
for (let attempt = 0; attempt < 24; attempt += 1) {
  try {
    const latest = JSON.parse(run('gh', ['api', `${pagesApi}/builds/latest`]));
    if (latest.commit === head && latest.status === 'built') {
      built = true;
      break;
    }
    if (latest.commit === head && latest.status === 'errored') {
      fail(latest.error?.message || 'GitHub Pages build failed.');
    }
  } catch {
    // gh may be unavailable; fall through to a short wait and recheck.
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
}

if (!built) {
  console.log(`Pushed. GitHub Pages may still be building: ${homepage}`);
  process.exit(0);
}

console.log(`Published ${homepage}`);
