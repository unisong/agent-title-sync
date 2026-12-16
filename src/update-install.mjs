import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, STATE_DB_PATH } from './config.mjs';
import { extractRelease, verifyInstallation, RELEASE_MANIFEST } from './update-archive.mjs';
import { inspectGit, prepareGitUpdate, switchGit } from './update-git.mjs';
import { downloadRelease } from './update-release.mjs';

function fileDigest(root) {
  return createHash('sha256').update(fs.readFileSync(path.join(root, RELEASE_MANIFEST))).digest('hex');
}

function checkRuntime(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.name !== 'agent-title-sync' || manifest.titleSyncDataVersion !== 2) {
    throw new Error('数据格式不同，请按发布说明手动迁移。');
  }
  const minimum = /^>=\s*(\d+\.\d+\.\d+)$/.exec(manifest.engines?.node)?.[1];
  if (!minimum || [minimum, '22.15.0'].some(version => process.versions.node.localeCompare(version, 'en', { numeric: true }) < 0)) {
    throw new Error('当前 Node.js 不满足安装要求，请按发布说明升级 Node.js。');
  }
}

function checkData() {
  if (!fs.existsSync(STATE_DB_PATH)) return;
  const database = new DatabaseSync(STATE_DB_PATH, { readOnly: true });
  try {
    if (database.prepare('PRAGMA user_version').get().user_version > 2) throw new Error('本机数据库已升级，请先确认版本兼容性。');
  } finally { database.close(); }
}

export async function inspectInstallation(root, version) {
  const git = fs.existsSync(path.join(root, '.git'));
  const kind = git ? 'git' : fs.existsSync(path.join(root, RELEASE_MANIFEST)) ? 'zip' : 'unknown';
  if (kind === 'unknown') return { kind, canUpdate: false, reason: '请先手动安装正式版中带版本号的 ZIP。' };
  try {
    if (root === path.parse(root).root || fs.lstatSync(root).isSymbolicLink() || !path.relative(root, DATA_DIR) ||
        DATA_DIR.startsWith(root + path.sep)) throw new Error('安装目录与数据目录重叠或指向链接，请手动更新。');
    checkRuntime(root);
    fs.accessSync(git ? root : path.dirname(root), fs.constants.W_OK);
    if (git) return await inspectGit(root);
    const verified = verifyInstallation(root, version);
    return { kind, commit: verified.commit, digest: fileDigest(root), canUpdate: true, reason: '' };
  } catch (error) {
    return { kind, canUpdate: false, modified: kind === 'zip', reason: error.code ? '请检查安装目录权限及文件是否完整。' : error.message };
  }
}

function slot(root, id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('备份标识无效。');
  return path.join(path.dirname(root), '.agent-title-sync-' + id);
}

function verifyCopy(folder, expected) {
  const actual = verifyInstallation(folder, expected.version);
  if (actual.commit !== expected.commit || fileDigest(folder) !== expected.digest) throw new Error('安装目录或备份已被修改。');
}

export function rollbackInfo(root, installation, backup) {
  if (!backup?.previous?.version || !backup.current?.commit || backup.kind !== installation.kind) return;
  const result = { version: backup.previous.version, canRollback: false };
  if (!installation.canUpdate || backup.current.commit !== installation.commit || backup.current.digest !== installation.digest) {
    return { ...result, reason: '当前安装已变化，无法直接回退。' };
  }
  if (installation.kind === 'zip') {
    try { verifyCopy(slot(root, backup.id), backup.previous); }
    catch { return { ...result, reason: '上一个版本的备份缺失或有改动。' }; }
  }
  return { ...result, canRollback: true };
}

function discardBackup(root, backup) {
  if (backup?.kind !== 'zip') return;
  const folder = slot(root, backup.id);
  verifyCopy(folder, backup.previous);
  fs.rmSync(folder, { recursive: true });
}

function swapFolders(root, incoming, outgoing) {
  if (fs.existsSync(outgoing)) throw new Error('备份目录已被占用，请重试。');
  fs.renameSync(root, outgoing);
  try { fs.renameSync(incoming, root); }
  catch (error) {
    fs.renameSync(outgoing, root);
    throw error;
  }
}

export async function installVersion({ root, from, release, backup, rollback, progress, restart, saveBackup, request }) {
  const git = from.kind === 'git';
  const id = randomUUID();
  const outgoing = slot(root, id);
  const incoming = rollback && !git ? slot(root, backup.id) : slot(root, randomUUID());
  const previous = { version: from.version, commit: from.commit, digest: from.digest };
  let target = rollback ? backup.previous : null;
  let staged = false;
  let switched = false;
  try {
    checkData();
    if (!rollback) {
      const buffer = await downloadRelease(release, request);
      progress('verify', 45, '正在核对版本、提交和文件清单。');
      fs.mkdirSync(incoming, { mode: 0o700 });
      staged = true;
      const verified = extractRelease(buffer, incoming, release.latest);
      if (verified.commit !== release.commit) throw new Error('安装包与正式版提交不一致。');
      checkRuntime(incoming);
      target = { ...verified, digest: git ? undefined : fileDigest(incoming) };
      if (git) {
        progress('verify', 55, '正在核对 Git 版本标签和快进条件。');
        await prepareGitUpdate(root, target.version, from.commit, target.commit);
      }
    }
    progress(rollback ? 'rollback' : 'install', 70, '正在保留当前版本并切换程序文件。');
    if (git) {
      await switchGit(root, previous.commit, target.commit, rollback);
    } else {
      verifyCopy(root, previous);
      verifyCopy(incoming, target);
      checkRuntime(incoming);
      if (process.cwd() === root || process.cwd().startsWith(root + path.sep)) process.chdir(path.dirname(root));
      swapFolders(root, incoming, outgoing);
      staged = false;
    }
    switched = true;
    checkRuntime(root);
    if (!git) verifyCopy(root, target);
    progress('restart', 88, '正在重启管理台并核对后台版本。');
    await restart(target);
  } catch (error) {
    if (switched) {
      try { progress('rollback', 90, '新版未通过检查，正在恢复原版本。'); } catch {}
      if (git) await switchGit(root, target.commit, previous.commit, !rollback);
      else {
        verifyCopy(outgoing, previous);
        swapFolders(root, outgoing, incoming);
        if (!rollback) {
          try { verifyCopy(incoming, target); staged = true; }
          catch { throw new Error('已保留切换后发生变化的文件，目录为 ' + incoming + '。'); }
        }
      }
    }
    throw error;
  } finally {
    if (staged) {
      try { fs.rmSync(incoming, { recursive: true }); } catch {}
    }
  }
  const saved = { kind: from.kind, id, previous, current: target };
  try { saveBackup(rollback ? null : saved); }
  catch { return '版本已切换，但未能保存回退记录，原备份已保留。'; }
  try { discardBackup(root, rollback ? saved : backup); }
  catch { return '版本已切换，之前的备份有变化，已保留。'; }
  return (rollback ? '已回退到 v' : '已更新到 v') + target.version + '。如使用常驻插件，请重新加载。';
}
