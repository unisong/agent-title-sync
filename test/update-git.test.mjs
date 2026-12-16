import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectGit, prepareGitUpdate, switchGit } from '../src/update-git.mjs';

const gitTest = spawnSync('git', ['--version'], { windowsHide: true, timeout: 5000 }).error?.code === 'ENOENT' ? test.skip : test;

function fixture(context) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ats Git 升级-'));
  context.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (args, input) => execFileSync('git', args, { cwd: root, env, input, windowsHide: true, timeout: 5000, encoding: 'utf8' }).trim();
  const snapshot = (version, previous = '') => {
    write('package.json', JSON.stringify({ name: 'agent-title-sync', version }) + '\n');
    git(['add', '--', 'package.json', '.gitignore']);
    const tree = git(['write-tree']);
    const identity = 'fixture <test@example.invalid> 1234567890 +0000';
    const parents = previous ? 'parent ' + previous + '\n' : '';
    return git(['hash-object', '-w', '-t', 'commit', '--stdin'], 'tree ' + tree + '\n' + parents + 'author ' + identity + '\ncommitter ' + identity + '\n\n' + version + '\n');
  };
  write('.git/HEAD', 'ref: refs/heads/main\n');
  write('.git/config', '[core]\n  repositoryformatversion = 0\n  autocrlf = false\n[remote "origin"]\n  url = https://github.com/unisong/agent-title-sync.git\n' +
    '  fetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n  remote = origin\n  merge = refs/heads/main\n');
  for (const directory of ['objects', 'refs']) fs.mkdirSync(path.join(root, '.git', directory));
  write('.gitignore', 'notes.local\n');
  const from = snapshot('1.6.0');
  const to = snapshot('1.6.1', from);
  write('.git/refs/heads/main', from + '\n');
  write('.git/refs/remotes/origin/main', to + '\n');
  write('.git/refs/agent-title-sync/releases/v1.6.1', to + '\n');
  git(['read-tree', '-m', '-u', to, from]);
  return { root, from, to, git, write };
}

gitTest('Git only updates to the checked release and rolls back a clean, unchanged checkout', async context => {
  const { root, from, to, git, write } = fixture(context);
  assert.deepEqual(await inspectGit(root), { kind: 'git', canUpdate: true, modified: false, commit: from, reason: '' });
  await assert.rejects(prepareGitUpdate(root, '1.6.0', from, to), /相同或较新/);
  await assert.rejects(prepareGitUpdate(root, '1.6.1', to, to), /提交已变化/);
  write('.git/refs/agent-title-sync/releases/v1.6.1', from + '\n');
  await assert.rejects(switchGit(root, from, to), /不一致/);
  write('.git/refs/agent-title-sync/releases/v1.6.1', to + '\n');
  await switchGit(root, from, to);
  assert.equal(git(['rev-parse', 'HEAD']), to);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version, '1.6.1');
  await assert.rejects(switchGit(root, from, to), /提交已变化/);
  await switchGit(root, to, from, true);
  assert.equal(git(['rev-parse', 'HEAD']), from);
  assert.equal(git(['rev-parse', 'origin/main']), to);
  write('notes.local', 'keep');
  await assert.rejects(switchGit(root, from, to), /忽略/);
  assert.equal(fs.readFileSync(path.join(root, 'notes.local'), 'utf8'), 'keep');
});

gitTest('Git refuses forks, private changes and rollback after an edit', async context => {
  const { root, from, to, git, write } = fixture(context);
  git(['config', 'core.worktree', path.dirname(root)]);
  assert.match((await inspectGit(root)).reason, /仓库根目录/);
  git(['config', '--unset', 'core.worktree']);
  write('.git/refs/remotes/origin/main', from + '\n');
  await assert.rejects(switchGit(root, from, to), /不一致/);
  write('.git/refs/remotes/origin/main', to + '\n');
  git(['remote', 'set-url', 'origin', 'https://example.invalid/agent-title-sync.git']);
  assert.equal((await inspectGit(root)).canUpdate, false);
  git(['remote', 'set-url', 'origin', 'https://github.com/unisong/agent-title-sync.git']);
  git(['update-index', '--skip-worktree', 'package.json']);
  assert.equal((await inspectGit(root)).modified, true);
  git(['update-index', '--no-skip-worktree', 'package.json']);
  await switchGit(root, from, to);
  write('package.json', 'user change');
  git(['add', 'package.json']);
  await assert.rejects(switchGit(root, to, from, true), /工作区/);
  assert.equal(git(['show', ':package.json']), 'user change');
  assert.equal(git(['rev-parse', 'HEAD']), to);
});
