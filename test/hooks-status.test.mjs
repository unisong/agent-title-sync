import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { getVerifiedHooksStatus, installAndVerifyHooks, installHooks, uninstallHooks } from '../src/hooks-installer.mjs';

function createHome(context) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-hooks-status-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    homeDir: home,
    runnerShim: path.join(home, '.agent-title-sync', 'run.mjs'),
    skipBackup: true,
  };
}

function createEnvironment(context) {
  const opts = createHome(context);
  const home = opts.homeDir;
  fs.mkdirSync(path.join(home, '.codex'));
  installHooks('codex', opts);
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
    command: `node "/home/user/.agent-title-sync/run.mjs" hook codex ${eventName}`,
    statusMessage: `Agent Title Sync · ${eventName}`,
  }));
}

test('Codex installation reports trust separately from a successful write and verifies once per install', async context => {
  const opts = createHome(context);
  const hooksPath = path.join(opts.homeDir, '.codex', 'hooks.json');
  const hooks = expectedHooks(hooksPath);
  let launches = 0;
  opts.codexVerification = {
    executable: 'test-codex',
    spawnProcess: () => {
      launches++;
      return successfulAppServer(hooks)();
    },
  };

  const missing = await installAndVerifyHooks('codex', opts);
  assert.equal(missing.codex.skipped, true);
  assert.equal(launches, 0);

  fs.mkdirSync(path.dirname(hooksPath));
  for (const hook of hooks) hook.trustStatus = 'untrusted';
  const first = await installAndVerifyHooks('codex', opts);
  assert.equal(launches, 1);
  assert.equal(first.codex.ok, true);
  assert.equal(first.codex.ready, false);
  assert.equal(first.codex.hookStatus.status, 'untrusted');
  assert.equal(first.codex.hookStatus.trustedEnabledCount, 0);
  assert.equal(first.codex.hookStatus.onlyTitleHooksPending, true);
  assert.equal(first.codex.hookStatus.expectedCount, 4);
  assert.match(first.codex.detail, /Codex CLI.*\/hooks.*信任/);

  for (const hook of hooks) hook.trustStatus = 'trusted';
  hooks[0].enabled = false;
  const disabled = await installAndVerifyHooks('codex', opts);
  assert.equal(disabled.codex.ready, false);
  assert.equal(disabled.codex.hookStatus.status, 'disabled');
  assert.equal(disabled.codex.hookStatus.trustedEnabledCount, 3);
  assert.match(disabled.codex.detail, /\/hooks.*启用/);

  hooks[0].enabled = true;
  const trusted = await installAndVerifyHooks('codex', opts);
  assert.equal(launches, 3);
  assert.equal(trusted.codex.ready, true);
  assert.equal(trusted.codex.hookStatus.status, 'installed');
  assert.equal(trusted.codex.hookStatus.trustedEnabledCount, 4);
  assert.match(trusted.codex.detail, /4\/4/);
  assert.doesNotMatch(trusted.codex.detail, /\/hooks/);
});

test('review guidance excludes batch trust if an unrelated hook also needs review', async context => {
  const { home, hooksPath } = createEnvironment(context);
  const hooks = expectedHooks(hooksPath);
  hooks[0].trustStatus = 'untrusted';
  hooks.push({ ...hooks[0], command: 'another-tool', trustStatus: 'modified' });
  const { codex } = await getVerifiedHooksStatus('codex', { homeDir: home,
    codexVerification: { executable: 'test-codex', spawnProcess: successfulAppServer(hooks) } });
  assert.equal(codex.onlyTitleHooksPending, false);
  assert.equal(codex.trustedEnabledCount, 3);
});

test('Codex labels new hooks, retains trusted legacy definitions and preserves mixed groups', async context => {
  const opts = createHome(context);
  const hooksPath = path.join(opts.homeDir, '.codex', 'hooks.json');
  fs.mkdirSync(path.dirname(hooksPath));
  installHooks('codex', opts);
  const data = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(data.hooks.Interrupt[0].hooks[0].timeout, 3);
  for (const [event, groups] of Object.entries(data.hooks)) {
    assert.equal(groups[0].hooks[0].statusMessage, `Agent Title Sync · ${event}`);
    delete groups[0].hooks[0].statusMessage;
  }
  const thirdParty = { type: 'command', command: 'other-agent-title-sync-wrapper' };
  data.hooks.Stop[0].hooks.push(thirdParty);
  fs.writeFileSync(hooksPath, JSON.stringify(data));
  const hooks = expectedHooks(hooksPath);
  hooks[0].trustStatus = 'untrusted';
  opts.codexVerification = { executable: 'test-codex', spawnProcess: successfulAppServer(hooks) };
  await installAndVerifyHooks('codex', opts);
  const updated = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(updated.hooks.UserPromptSubmit[0].hooks[0].statusMessage, 'Agent Title Sync · UserPromptSubmit');
  assert.deepEqual(updated.hooks.Stop, data.hooks.Stop);
  const stamp = fs.statSync(hooksPath).mtimeMs;
  await installAndVerifyHooks('codex', opts);
  assert.equal(fs.statSync(hooksPath).mtimeMs, stamp);
  assert.equal(uninstallHooks('codex', opts).codex.removed, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')).hooks, { Stop: [{ hooks: [thirdParty] }] });
});

test('Codex installation preserves a successful write when verification is unavailable', async context => {
  const opts = createHome(context);
  fs.mkdirSync(path.join(opts.homeDir, '.codex'));
  const result = await installAndVerifyHooks('codex', {
    ...opts,
    codexVerification: { executable: 'missing-codex', spawnProcess: missingExecutable },
  });
  assert.equal(result.codex.ok, true);
  assert.equal(result.codex.ready, false);
  assert.equal(result.codex.hookStatus.status, 'unverified');
  assert.equal(result.codex.hookStatus.verification.errorCode, 'EXECUTABLE_NOT_FOUND');
  assert.match(result.codex.detail, /无法核验/);
});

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
