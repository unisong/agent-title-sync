import test from 'node:test';
import assert from 'node:assert/strict';
import { canOpenCodexCli, codexCliCommand, openCodexCli } from '../src/codex-cli.mjs';

const executable = "D:\\Program Files\\用户's & QA\\codex.exe";
const hook = { status: 'untrusted', verification: { status: 'verified', executable } };
const options = { platform: 'win32', homeDir: 'C:\\Users\\Test User [x]&' };

test('only verified local Codex review states can open the interactive terminal', async () => {
  for (const status of ['untrusted', 'partial', 'disabled']) {
    assert.equal(canOpenCodexCli({ ...hook, status }, options), true);
  }
  for (const status of ['installed', 'unverified', 'not_installed', 'unavailable']) {
    assert.equal(canOpenCodexCli({ ...hook, status }, options), false);
  }
  assert.equal(canOpenCodexCli(hook, { platform: 'linux' }), false);
  for (const exe of ['https://example.test/codex.exe', 'C:\\bad.exe" /flag.exe', 'local.cmd']) {
    assert.equal(canOpenCodexCli({ ...hook, verification: { status: 'verified', executable: exe } }, options), false);
  }
  await assert.rejects(openCodexCli({ ...hook, status: 'installed' }, options), /不支持/);
});

test('Desktop opens the verified exe with --no-daemon in a new console, checking its own PID', async () => {
  const runFile = async (program, args, opts) => {
    assert.ok(opts.windowsHide && opts.timeout > 0);
    if (program === executable) {
      assert.deepEqual(args, ['--help']);
      return { stdout: 'Options:\r\n      --no-daemon\r\n          Run without the shared server' };
    }
    assert.match(program, /powershell\.exe$/i);
    assert.equal(opts.env.ATS_CLI_FLAGS, ' --no-daemon');
    assert.equal(opts.env.ATS_CLI_PATH, executable);
    assert.equal(opts.env.ATS_CLI_CWD, options.homeDir);
    assert.equal(args.join(' ').includes(options.homeDir), false);
    assert.equal(args.join(' ').includes(executable), false);
    assert.match(args.at(-1), /Win32_Process.+Create/);
    assert.match(args.at(-1), /WaitForExit/);
    return { stdout: 'running:12345\r\n' };
  };
  const opts = { ...options, runFile };
  const { command } = await codexCliCommand(hook, opts);
  assert.equal(command, "& 'D:\\Program Files\\用户''s & QA\\codex.exe' --no-daemon -C 'C:\\Users\\Test User [x]&'");
  assert.deepEqual(await openCodexCli(hook, opts), { ok: true, pid: 12345 });
});

test('older Codex on PATH can launch without unsupported flags', async () => {
  const pathHook = { ...hook, verification: { status: 'verified', executable: 'codex.exe' } };
  const launch = await codexCliCommand(pathHook, { ...options, searchPath: 'relative;D:\\CLI',
    exists: file => file === 'D:\\CLI\\codex.exe', runFile: async () => ({ stdout: 'Usage: codex [OPTIONS]' }) });
  assert.equal(launch.command, "& 'D:\\CLI\\codex.exe' -C 'C:\\Users\\Test User [x]&'");
});

test('the terminal and manual fallback both target the verified custom profile', async () => {
  const custom = { ...hook, path: "D:\\用户's profile\\hooks.json" };
  const runFile = async (program, args, opts) => {
    if (program === executable) return { stdout: ' --no-daemon' };
    assert.equal(opts.env.CODEX_HOME, "D:\\用户's profile");
    return { stdout: 'running:123' };
  };
  const { command } = await codexCliCommand(custom, { ...options, runFile });
  assert.ok(command.includes("$env:CODEX_HOME = 'D:\\用户''s profile'"));
  assert.match(command, /finally .*\$env:CODEX_HOME = \$previous/);
  await openCodexCli(custom, { ...options, runFile });
});

test('a successful launcher cannot mask an immediate CLI exit, startup failure or timeout', async () => {
  for (const [result, error] of [['exited:1', /立即退出.*1/], ['exited:0', /立即退出/], ['failed:2', /系统代码 2/], ['', /无法确认/], [null, /超时/]]) {
    const runFile = async program => {
      if (program === executable) return { stdout: ' --no-daemon' };
      if (result === null) throw Object.assign(new Error(), { killed: true });
      return { stdout: result };
    };
    await assert.rejects(openCodexCli(hook, { ...options, runFile }), error);
  }
});
