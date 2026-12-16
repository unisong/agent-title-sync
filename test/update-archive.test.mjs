import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReleaseManifest, extractRelease, RELEASE_MANIFEST, verifyInstallation } from '../src/update-archive.mjs';

const version = '1.6.0';
const fixturePackage = { name: 'agent-title-sync', version, engines: { node: '>=22.5.0' }, titleSyncDataVersion: 2 };
const command = fileURLToPath(new URL('../scripts/package-release.mjs', import.meta.url));
const gitTest = spawnSync('git', ['--version'], { windowsHide: true, timeout: 5000 }).error?.code === 'ENOENT' ? test.skip : test;

function fixture(context) {
  const root = fs.realpathSync(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(root, 'ats-archive-'));
  context.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temp)), root);
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const source = path.join(temp, 'source');
  for (const name of ['bin/agent-title-sync.mjs', 'src/cli.mjs', 'src/web-ui.mjs', 'src/update-archive.mjs']) {
    fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
    fs.writeFileSync(path.join(source, name), name.repeat(50));
  }
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify(fixturePackage));
  fs.writeFileSync(path.join(source, '.gitattributes'), 'src/version.mjs export-subst\n');
  fs.writeFileSync(path.join(source, 'src/version.mjs'), '$Format:%h$');
  return { source, temp };
}

test('managed ZIP installations retain their complete file set and data compatibility', context => {
  const { source } = fixture(context);
  const commit = '1'.repeat(40);
  assert.throws(() => verifyInstallation(source), /缺少正式版清单/);
  const manifest = path.join(source, RELEASE_MANIFEST);
  fs.writeFileSync(manifest, createReleaseManifest(source, commit));
  assert.deepEqual(verifyInstallation(source, version), { version, commit });
  assert.throws(() => verifyInstallation(source, '1.7.0'), /版本/);
  const extra = path.join(source, 'personal.txt');
  fs.writeFileSync(extra, 'local');
  assert.throws(() => verifyInstallation(source), /新增.*personal\.txt/);
  fs.unlinkSync(extra);
  fs.mkdirSync(extra);
  assert.throws(() => verifyInstallation(source), /空目录/);
  fs.rmdirSync(extra);
  const pkg = path.join(source, 'package.json');
  fs.writeFileSync(pkg, JSON.stringify({ ...fixturePackage, titleSyncDataVersion: 3 }));
  assert.throws(() => verifyInstallation(source), /数据格式/);
  assert.throws(() => createReleaseManifest(source, commit), /数据格式/);
  fs.writeFileSync(pkg, JSON.stringify(fixturePackage));
  const changed = path.join(source, 'src/cli.mjs');
  fs.writeFileSync(changed, 'local');
  assert.throws(() => verifyInstallation(source), /cli\.mjs.*改动/);
  fs.unlinkSync(changed);
  assert.throws(() => verifyInstallation(source), /缺少/);
});

function packageFixture(context) {
  const { source, temp } = fixture(context);
  const options = { cwd: source, timeout: 15000, windowsHide: true, encoding: 'utf8', stdio: 'pipe' };
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], options).trim();
  git('init', '-q');
  git('add', '-A');
  const commit = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', git('write-tree'), '-m', 'release');
  git('update-ref', 'HEAD', commit);
  git('tag', 'v1.7.0', commit);
  fs.writeFileSync(path.join(source, 'src/cli.mjs'), 'uncommitted');
  const output = path.join(temp, 'agent-title-sync-v' + version + '.zip');
  const pack = (...args) => execFileSync(process.execPath, [command, '--output', output, ...args], options);
  return { temp, git, commit, pack, output };
}

gitTest('git archive packages only the selected commit and rejects altered or unsafe ZIPs before writing', context => {
  const { temp, git, commit, pack, output } = packageFixture(context);
  assert.throws(() => pack('--ref', 'v1.7.0'), /版本标签/);
  assert.equal(JSON.parse(pack()).commit, commit);
  const buffer = fs.readFileSync(output);
  const dest = path.join(temp, 'extract');
  fs.mkdirSync(dest);
  const corrupt = Buffer.from(buffer);
  corrupt[corrupt.indexOf(Buffer.from('src/version.mjs export-subst'))] ^= 1;
  const badName = Buffer.from(buffer);
  const original = Buffer.from('src/cli.mjs');
  for (let index = badName.indexOf(original); index !== -1; index = badName.indexOf(original, index + original.length)) {
    badName.write('../bad.file', index);
  }
  assert.throws(() => extractRelease(corrupt, dest, version), /校验/);
  assert.throws(() => extractRelease(badName, dest, version), /路径/);
  assert.throws(() => extractRelease(buffer.subarray(1), dest, version), /损坏/);
  assert.throws(() => extractRelease(buffer, dest, '1.7.0'), /版本/);
  assert.deepEqual(fs.readdirSync(dest), []);
  assert.deepEqual(extractRelease(buffer, dest, version), { version, commit });
  assert.deepEqual(verifyInstallation(dest), { version, commit });
  assert.notEqual(fs.readFileSync(path.join(dest, 'src/cli.mjs'), 'utf8'), 'uncommitted');
  assert.equal(fs.readFileSync(path.join(dest, 'src/version.mjs'), 'utf8'), git('rev-parse', '--short', commit));
  assert.throws(() => extractRelease(buffer, dest, version), /空的临时目录/);
});

gitTest('ZIP update and recovery preserve late edits and allow rollback only to an intact backup', async context => {
  const { temp, commit, pack, output } = packageFixture(context);
  const { source: root } = fixture(context);
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
  Object.assign(process.env, { HOME: temp, USERPROFILE: temp, CODEX_HOME: path.join(temp, '.codex') });
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { DATA_DIR } = await import('../src/config.mjs');
  assert.equal(path.dirname(DATA_DIR), temp);
  const { inspectInstallation, installVersion, rollbackInfo } = await import('../src/update-install.mjs');
  const { releaseInfo } = await import('../src/update-release.mjs');
  const old = '1.5.9';
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...fixturePackage, version: old }));
  fs.writeFileSync(path.join(root, RELEASE_MANIFEST), createReleaseManifest(root, 'a'.repeat(40)));
  pack();
  const buffer = fs.readFileSync(output);
  const name = path.basename(output);
  const asset = { name, state: 'uploaded', size: buffer.length, digest: 'sha256:' + createHash('sha256').update(buffer).digest('hex'),
    browser_download_url: 'https://github.com/unisong/agent-title-sync/releases/download/v' + version + '/' + name };
  const request = async url => url === asset.browser_download_url ? new Response(buffer)
    : Response.json({ tag_name: 'v' + version, target_commitish: commit, assets: [asset] });
  const release = await releaseInfo(request);
  const from = { ...await inspectInstallation(root, old), version: old };
  assert.equal(from.canUpdate, true, from.reason);
  let backup;
  const params = { root, from, release, request, progress() {}, restart: assert.fail, saveBackup(value) { backup = value; } };
  const extra = path.join(root, 'mine.txt');
  await assert.rejects(installVersion({ ...params, progress(phase) {
    if (phase === 'install') fs.writeFileSync(extra, 'late');
  } }), /新增.*mine\.txt/);
  assert.equal(fs.readFileSync(extra, 'utf8'), 'late');
  fs.unlinkSync(extra);
  await assert.rejects(installVersion({ ...params, restart() {
    fs.writeFileSync(extra, 'during restart');
    throw new Error('startup failed');
  } }), /已保留/);
  assert.equal(verifyInstallation(root).version, old);
  const parent = path.dirname(root);
  const saved = fs.readdirSync(parent).find(entry => entry.startsWith('.agent-title-sync-'));
  assert.equal(fs.readFileSync(path.join(parent, saved, 'mine.txt'), 'utf8'), 'during restart');
  assert.equal(backup, undefined);
  const restart = target => assert.equal(verifyInstallation(root).commit, target.commit);
  await installVersion({ ...params, restart });
  const current = { ...await inspectInstallation(root, version), version };
  const changed = path.join(parent, '.agent-title-sync-' + backup.id, 'notes.md');
  fs.writeFileSync(changed, 'keep');
  assert.equal(rollbackInfo(root, current, backup).canRollback, false);
  await assert.rejects(installVersion({ ...params, rollback: true, from: current, backup }), /新增.*notes\.md/);
  assert.equal(fs.readFileSync(changed, 'utf8'), 'keep');
  fs.unlinkSync(changed);
  assert.equal(rollbackInfo(root, current, backup).canRollback, true);
  await installVersion({ ...params, restart, rollback: true, from: current, backup });
  assert.equal(verifyInstallation(root).version, old);
  assert.equal(backup, null);
});
