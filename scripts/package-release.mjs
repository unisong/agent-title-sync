import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createReleaseManifest, extractRelease, MAX_ARCHIVE_BYTES, RELEASE_MANIFEST } from '../src/update-archive.mjs';

const { values } = parseArgs({ options: {
  ref: { type: 'string', default: 'HEAD' },
  output: { type: 'string' },
  'extract-to': { type: 'string' },
} });

function git(...args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.bigFileThreshold=64m', ...args], {
    timeout: 30000, maxBuffer: MAX_ARCHIVE_BYTES, windowsHide: true,
  });
}

const commit = git('rev-parse', '--verify', '--end-of-options', values.ref + '^{commit}').toString().trim();
const archive = (...extra) => git('archive', '--format=zip', '--prefix=agent-title-sync/', ...extra, commit);
const manifest = createReleaseManifest(archive(), commit);
const { version } = JSON.parse(manifest);
if (values.ref.startsWith('v') && values.ref !== 'v' + version) throw new Error('版本标签与 package.json 不一致');
const filename = 'agent-title-sync-v' + version + '.zip';
const output = path.resolve(values.output || filename);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-package-'));
const file = path.join(temp, RELEASE_MANIFEST);
try {
  fs.writeFileSync(file, manifest, { flag: 'wx' });
  const buffer = archive('--add-file=' + file);
  if (values['extract-to']) extractRelease(buffer, path.resolve(values['extract-to']), version);
  fs.writeFileSync(output, buffer, { flag: 'wx' });
  console.log(JSON.stringify({ version, commit, output, sha256: createHash('sha256').update(buffer).digest('hex') }));
} finally {
  fs.rmSync(file, { force: true });
  fs.rmdirSync(temp);
}
