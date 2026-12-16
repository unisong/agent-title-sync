import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, loadConfig, PROJECT_ROOT, RUNTIME_DIR, UI_INFO_PATH } from './config.mjs';
import { describeRelease, releaseInfo } from './update-release.mjs';
import { inspectInstallation, installVersion, rollbackInfo } from './update-install.mjs';
import { readLocalVersion } from './version.mjs';
import { serviceHealth } from './service-health.mjs';

const day = 86400000;
const scope = createHash('sha256').update(PROJECT_ROOT).digest('hex').slice(0, 16);
const file = name => path.join(RUNTIME_DIR, 'update-' + scope + '-' + name + '.json');

function read(name) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return null; }
}

function activeOperation() {
  const lock = read('lock');
  if (!lock || !Number.isSafeInteger(lock.pid) || lock.pid < 1) return;
  try { process.kill(lock.pid, 0); return lock; } catch { return; }
}

function acquire(id) {
  if (activeOperation()) throw new Error('已有版本切换任务，请稍后再试。');
  if (fs.existsSync(file('lock'))) {
    if (Date.now() - fs.statSync(file('lock')).mtimeMs < 10000) throw new Error('正在准备版本切换，请稍后再试。');
    fs.unlinkSync(file('lock'));
  }
  fs.writeFileSync(file('lock'), JSON.stringify({ id, pid: process.pid }), { flag: 'wx' });
}

function releaseLock(id) {
  try { if (read('lock')?.id === id) fs.unlinkSync(file('lock')); } catch {}
}

function message(error) {
  if (error.name === 'TimeoutError') return '连接 GitHub 超时，请稍后重试。';
  if (error instanceof TypeError) return '无法连接 GitHub，请检查网络后重试。';
  if (['EACCES', 'EBUSY', 'EPERM'].includes(error.code)) return '无法切换程序文件，请检查权限，关闭占用安装目录的终端后重试。';
  if (error.code === 'ENOSPC') return '可用磁盘空间不足。';
  if (error.code || error instanceof SyntaxError) return '无法核验或切换版本，请检查安装文件和运行环境。';
  return error.message;
}

function due(cache) {
  const age = Date.now() - cache?.attemptedAt;
  return !Number.isFinite(age) || age < 0 || age >= day;
}

export function createUpdateManager({ running, commit, restart, busy, request, finish }) {
  let token = randomUUID();
  let checking;
  let installing = false;
  let inspected;
  let checkedAt = 0;

  async function status(force = false) {
    const progress = read('progress');
    const active = activeOperation();
    if (progress && !['done', 'failed'].includes(progress.phase) && active?.id !== progress.id) {
      progress.phase = 'failed';
      progress.message = '上次更新被中断，请核对当前版本后重试。';
    }
    if (!inspected || (!active && (force || Date.now() - checkedAt > 15000))) {
      inspected = inspectInstallation(PROJECT_ROOT, running.version);
      checkedAt = Date.now();
    }
    const installation = { ...await inspected };
    const health = serviceHealth(running);
    if (!active && (!health.backgroundReady || !running.fingerprint || !commit || !installation.commit?.startsWith(commit))) {
      installation.canUpdate = false;
      installation.reason ||= '运行版本与安装目录无法核对，请重启管理台。';
    }
    const cache = read('cache');
    const release = describeRelease(cache?.release, running.version, installation);
    const rollback = rollbackInfo(PROJECT_ROOT, installation, read('backup'));
    return { installation, release, rollback, health, progress, token: active ? null : token,
      checkError: cache?.error || '', autoCheckUpdates: loadConfig().ui.autoCheckUpdates, autoDue: due(cache) };
  }

  async function check(automatic) {
    if (installing || activeOperation()) return status();
    if (checking) return checking;
    if (automatic && (!loadConfig().ui.autoCheckUpdates || !due(read('cache')))) return status();
    checking = (async () => {
      const cache = { attemptedAt: Date.now() };
      try { cache.release = await releaseInfo(request); }
      catch (error) { cache.error = message(error); }
      atomicWriteJson(file('cache'), cache);
      token = randomUUID();
      return status(true);
    })().finally(() => { checking = null; });
    return checking;
  }

  async function start(action, body) {
    if (installing || checking || activeOperation() || busy()) throw new Error('有其他操作正在进行，请在完成后重试。');
    if (!body || body.token !== token || typeof body.version !== 'string') throw new Error('确认已过期，请重新检查版本。');
    const rollback = action === 'rollback';
    if (!rollback && action !== 'install') throw new Error('无效的更新操作。');
    const id = randomUUID();
    installing = true;
    try {
      const state = await status(true);
      if (state.token !== body.token || busy()) throw new Error('检查后状态已变化，请重新确认。');
      const { installation, release } = state;
      if (!installation.canUpdate) throw new Error(installation.reason);
      if (rollback ? !state.rollback?.canRollback || state.rollback.version !== body.version
        : !release?.installable || release.latest !== body.version || state.checkError) throw new Error('未找到匹配的可用版本，请重新检查。');
      const owner = JSON.parse(fs.readFileSync(UI_INFO_PATH, 'utf8'));
      if (owner.pid !== process.pid || readLocalVersion()?.fingerprint !== running.fingerprint) throw new Error('当前管理台已变化，请重新打开。');
      const from = { ...installation, version: running.version };
      const progress = (phase, percent, message) => atomicWriteJson(file('progress'), { id, phase, percent, message, version: body.version });
      acquire(id);
      token = randomUUID();
      progress(rollback ? 'rollback' : 'download', 10, rollback ? '正在核对上一版本。' : '正在下载 GitHub 正式版。');
      const result = { ...state, progress: read('progress'), token: null };
      setImmediate(async () => {
        let restarting = false;
        try {
          const outcome = await installVersion({ root: PROJECT_ROOT, from, release, backup: read('backup'), rollback, progress, request,
            restart: async target => { restarting = true; await restart(target, id); },
            saveBackup: backup => atomicWriteJson(file('backup'), backup),
          });
          try { progress('done', 100, outcome); } catch {}
        } catch (error) {
          let reason = message(error);
          if (restarting) {
            try { await restart(from, id); reason += ' 已恢复 v' + from.version + '。'; }
            catch { reason += ' 请从原安装目录重新打开管理台并核对版本。'; }
          }
          try { progress('failed', 100, reason); } catch {}
        } finally {
          installing = false;
          inspected = null;
          releaseLock(id);
          if (restarting) finish();
        }
      });
      return result;
    } catch (error) {
      installing = false;
      releaseLock(id);
      throw error;
    }
  }

  return { status, check, start, active: () => installing || Boolean(activeOperation()) };
}
