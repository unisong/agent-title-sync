import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const repository = 'https://github.com/unisong/agent-title-sync.git';
const upstream = 'refs/remotes/origin/main';
const releaseRef = version => 'refs/agent-title-sync/releases/v' + version;
const commitId = /^[0-9a-f]{40}$/;
const versionId = /^\d+\.\d+\.\d+$/;

async function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ALLOW_PROTOCOL = 'https';
  const { stdout } = await execute('git', [
    '--no-replace-objects', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'http.followRedirects=false', ...args,
  ], { cwd: root, env, windowsHide: true, timeout: args[0] === 'fetch' ? 45000 : 8000 });
  return stdout.trimEnd();
}

async function ancestor(root, from, to) {
  try {
    await git(root, ['merge-base', '--is-ancestor', from, to]);
    return true;
  } catch { return false; }
}

export async function inspectGit(root) {
  const info = { kind: 'git', canUpdate: false, commit: null };
  const blocked = reason => ({ ...info, reason });
  try {
    const metadata = path.join(root, '.git');
    if (!fs.lstatSync(metadata).isDirectory() || fs.existsSync(path.join(metadata, 'commondir'))) {
      return blocked('关联工作树或子模块请用 Git 手动更新。');
    }
    const [folder, commit] = (await git(root, ['rev-parse', '--show-toplevel', '--verify', 'HEAD'])).split(/\r?\n/);
    if (!commitId.test(commit) || !path.isAbsolute(folder) || path.relative(fs.realpathSync.native(root), fs.realpathSync.native(folder))) {
      return blocked('未识别安装仓库根目录。');
    }
    info.commit = commit;
    const pending = ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_START',
      'rebase-merge', 'rebase-apply', 'sequencer', 'info/grafts'];
    if (pending.some(file => fs.existsSync(path.join(metadata, file)))) return blocked('Git 有未结束的操作或特殊历史，请先手动检查。');
    const [status, entries, refs, urls, resolved] = await Promise.all([
      git(root, ['status', '--porcelain=v1', '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=none']),
      git(root, ['ls-files', '-v', '-z']),
      git(root, ['rev-parse', '--symbolic-full-name', 'HEAD', '@{upstream}']).catch(() => ''),
      git(root, ['remote', 'get-url', '--all', 'origin']).catch(() => ''),
      git(root, ['ls-remote', '--get-url', repository]),
    ]);
    info.modified = Boolean(status) || entries.split('\0').some(entry => entry && !entry.startsWith('H '));
    if (info.modified) return blocked('工作区有改动、未跟踪或忽略的文件，已保留本地内容。请用 Git 手动更新。');
    if (refs.replaceAll('\r', '') !== 'refs/heads/main\n' + upstream) return blocked('仅支持跟踪 origin/main 的 main 分支。');
    if (![repository, repository.slice(0, -4)].includes(urls) || resolved !== repository) return blocked('仅支持原项目的 GitHub HTTPS 仓库。');
    if (!await ancestor(root, commit, upstream)) return blocked('本地已有额外提交或分支已分叉，请用 Git 手动更新。');
    return { ...info, canUpdate: true, reason: '' };
  } catch {
    return blocked('无法核实 Git 工作区，请检查 Git 安装和目录权限。');
  }
}

async function requireClean(root, expectedHead) {
  const current = await inspectGit(root);
  if (!current.canUpdate) throw new Error(current.reason);
  if (current.commit !== expectedHead) throw new Error('检查后当前提交已变化，请重新检查更新。');
}

async function packageVersion(root, commit) {
  const manifest = JSON.parse(await git(root, ['show', commit + ':package.json']));
  if (manifest.name !== 'agent-title-sync' || !versionId.test(manifest.version)) throw new Error('无法核实项目版本。');
  return manifest.version;
}

async function verifyRelease(root, version, target) {
  const tagged = await git(root, ['rev-parse', '--verify', releaseRef(version) + '^{commit}']);
  if (tagged !== target || !await ancestor(root, target, upstream)) throw new Error('正式版标签与安装包或官方分支不一致。');
}

export async function prepareGitUpdate(root, version, expectedHead, targetCommit) {
  if (!versionId.test(version) || !commitId.test(expectedHead) || !commitId.test(targetCommit)) throw new Error('正式版信息无效。');
  await requireClean(root, expectedHead);
  const installed = await packageVersion(root, expectedHead);
  if (version.localeCompare(installed, 'en', { numeric: true }) <= 0) throw new Error('当前版本已相同或较新。');
  try {
    await git(root, ['fetch', '--atomic', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head',
      '--no-auto-maintenance', '--refmap=', repository, 'refs/heads/main:' + upstream, 'refs/tags/v' + version + ':' + releaseRef(version)]);
  } catch { throw new Error('无法从 GitHub 获取正式版，请检查网络和 Git 版本。'); }
  await verifyRelease(root, version, targetCommit);
  if (await packageVersion(root, targetCommit) !== version || !await ancestor(root, expectedHead, targetCommit)) {
    throw new Error('正式版与本地代码无法快进合并，已保留当前版本。');
  }
  return { from: expectedHead, to: targetCommit };
}

export async function switchGit(root, from, to, rollback = false) {
  if (!commitId.test(from) || !commitId.test(to) || from === to) throw new Error('Git 更新提交无效。');
  const [older, newer] = rollback ? [to, from] : [from, to];
  const version = await packageVersion(root, newer);
  await verifyRelease(root, version, newer);
  if (!await ancestor(root, older, newer) || version.localeCompare(await packageVersion(root, older), 'en', { numeric: true }) <= 0) {
    throw new Error('Git 历史或版本不匹配，已停止切换。');
  }
  await requireClean(root, from);
  try {
    await git(root, rollback ? ['reset', '--keep', to] : ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', to]);
  } catch { throw new Error('Git 无法切换版本，请检查文件占用或新增改动。'); }
  await requireClean(root, to);
}
