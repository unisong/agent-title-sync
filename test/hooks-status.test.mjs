import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { getVerifiedHooksStatus, installHooks } from '../src/hooks-installer.mjs';

function createEnvironment(context) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-hooks-status-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.codex'));
  installHooks('codex', {
    homeDir: home,
    runnerShim: path.join(home, '.agent-title-sync', 'run.mjs'),
    skipBackup: true,
  });
  return { home, hooksPath: path.join(home, '.codex', 'hooks.json') };
}

function createProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new EventEmitter();
  child.stdin.write = () => true;
  child.stdin.end = () => {};
  child.kill = () => { child.killed = true; };
  return child;
}

function successfulAppServer(hooks) {
  return executable => {
    const child = createProcess();
    child.stdin.write = line => {
      const { id } = JSON.parse(line);
      if (id === 1) queueMicrotask(() => child.stdout.write('{"id":1,"result":{}}\n'));
      if (id === 2) queueMicrotask(() => child.stdout.write(JSON.stringify({ id: 2, result: { data: [{ hooks }] } }) + '\n'));
      return true;
    };
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
}

function missingExecutable() {
  const child = createProcess();
  queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn codex.exe ENOENT'), { code: 'ENOENT' })));
  return child;
}

function expectedHooks(sourcePath) {
  return ['userPromptSubmit', 'permissionRequest', 'stop', 'interrupt'].map(eventName => ({
    source: 'user',
    sourcePath,
    eventName,
    enabled: true,
    trustStatus: 'trusted',
    name: 'agent-title-sync',
  }));
}

test('Codex hook verification prefers the desktop package and only then falls back to PATH', async context => {
  const { home, hooksPath } = createEnvironment(context);
  const executable = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\resources\\codex.exe';
  const commands = [];
  const result = await getVerifiedHooksStatus('codex', {
    homeDir: home,
    codexVerification: {
      platform: 'win32',
      resolveFallback: async () => executable,
      spawnProcess: command => {
        commands.push(command);
        return command === executable ? missingExecutable() : successfulAppServer(expectedHooks(hooksPath))(command);
      },
    },
  });

  assert.deepEqual(commands, [executable, 'codex.exe']);
  assert.equal(result.codex.status, 'installed');
  assert.equal(result.codex.trustedEnabledCount, 4);
  assert.equal(result.codex.expectedCount, 4);
  assert.deepEqual(result.codex.verification, {
    status: 'verified', executable: 'codex.exe', errorCode: null, message: null,
  });
});

test('Codex hook verification reports executable resolution failures', async context => {
  const { home } = createEnvironment(context);
  const result = await getVerifiedHooksStatus('codex', {
    homeDir: home,
    codexVerification: {
      platform: 'win32',
      spawnProcess: missingExecutable,
      resolveFallback: () => { throw new Error('当前用户未注册 OpenAI.Codex 桌面应用'); },
    },
  });

  assert.equal(result.codex.status, 'unverified');
  assert.deepEqual(result.codex.verification, {
    status: 'unavailable',
    executable: 'codex.exe',
    errorCode: 'EXECUTABLE_NOT_FOUND',
    message: '找不到 Codex 可执行文件：codex.exe；桌面应用路径查询失败：当前用户未注册 OpenAI.Codex 桌面应用',
  });
  assert.match(result.codex.detail, /当前用户未注册 OpenAI.Codex/);
});

test('Codex hook verification distinguishes timeout, early exit and invalid app-server responses', async context => {
  const { home } = createEnvironment(context);
  const timeout = await getVerifiedHooksStatus('codex', {
    homeDir: home,
    codexVerification: {
      platform: 'linux',
      timeoutMs: 5,
      spawnProcess: () => createProcess(),
    },
  });
  assert.equal(timeout.codex.verification.errorCode, 'TIMEOUT');
  assert.match(timeout.codex.verification.message, /5 毫秒内/);

  const exited = await getVerifiedHooksStatus('codex', {
    homeDir: home,
    codexVerification: {
      platform: 'linux',
      spawnProcess: () => {
        const child = createProcess();
        queueMicrotask(() => child.emit('exit', 23, null));
        return child;
      },
    },
  });
  assert.equal(exited.codex.verification.errorCode, 'PROCESS_EXITED');
  assert.match(exited.codex.verification.message, /退出码 23/);

  const invalid = await getVerifiedHooksStatus('codex', {
    homeDir: home,
    codexVerification: {
      platform: 'linux',
      spawnProcess: () => {
        const child = createProcess();
        child.stdin.write = line => {
          const { id } = JSON.parse(line);
          queueMicrotask(() => child.stdout.write(JSON.stringify(id === 1
            ? { id, result: {} }
            : { id, result: { data: [] } }) + '\n'));
          return true;
        };
        queueMicrotask(() => child.emit('spawn'));
        return child;
      },
    },
  });
  assert.equal(invalid.codex.verification.errorCode, 'PROTOCOL_ERROR');
  assert.match(invalid.codex.verification.message, /预期的 hooks\/list/);
});
