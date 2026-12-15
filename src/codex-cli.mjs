import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const REVIEW_STATES = new Set(['untrusted', 'disabled', 'partial']);

// Create a real console outside the web server's job and watch the CLI itself.
// Keep the executable and working directory out of PowerShell source text.
const LAUNCH = `
$ErrorActionPreference = 'Stop'
$line = '"' + $env:ATS_CLI_PATH + '"' + $env:ATS_CLI_FLAGS
$directory = $env:ATS_CLI_CWD
$env:ATS_CLI_PATH = $env:ATS_CLI_FLAGS = $env:ATS_CLI_CWD = $null
$variables = [Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { $_.Key + '=' + $_.Value }
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
  CreateFlags = [uint32]16
  ShowWindow = [uint16]1
  EnvironmentVariables = [string[]]$variables
}
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $line
  CurrentDirectory = $directory
  ProcessStartupInformation = $startup
}
if ($created.ReturnValue -ne 0) { Write-Output ('failed:' + $created.ReturnValue); exit 0 }
$cli = Get-Process -Id $created.ProcessId -ErrorAction SilentlyContinue
if (!$cli) { Write-Output 'exited:unknown' }
elseif ($cli.WaitForExit(2200)) { Write-Output ('exited:' + $cli.ExitCode) }
else { Write-Output ('running:' + $cli.Id) }
`;

function cliExecutable(hook, { platform = process.platform, searchPath = process.env.PATH, exists = fs.existsSync } = {}) {
  if (platform !== 'win32' || !REVIEW_STATES.has(hook?.status) || hook.verification?.status !== 'verified') return null;
  let exe = hook.verification.executable;
  if (exe === 'codex.exe') {
    exe = (searchPath || '').split(';').map(dir => path.win32.join(dir.replace(/^"|"$/g, ''), 'codex.exe'))
      .find(file => path.win32.isAbsolute(file) && exists(file));
  }
  return typeof exe === 'string' && /^[a-z]:[\\/][^"\r\n]+\.exe$/i.test(exe) ? exe : null;
}

export function canOpenCodexCli(hook, options) {
  return Boolean(cliExecutable(hook, options));
}

export async function codexCliCommand(hook, options = {}) {
  const executable = cliExecutable(hook, options);
  if (!executable) return null;
  const run = options.runFile || runFile;
  // The Desktop bundle can run app-server but lacks the standalone daemon package.
  // Older CLI builds predate both the daemon and the flag.
  let stdout;
  try {
    ({ stdout } = await run(executable, ['--help'], { windowsHide: true, timeout: 3000 }));
  } catch (error) {
    throw new Error(error.killed ? '检测 Codex CLI 启动参数超时' : '无法读取 Codex CLI 支持的启动参数');
  }
  const flags = /^\s*--no-daemon(?:\s|$)/m.test(stdout) ? ' --no-daemon' : '';
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const cwd = options.homeDir || os.homedir();
  const codexDir = hook.path ? path.win32.dirname(hook.path) : path.win32.join(cwd, '.codex');
  const command = `& ${quote(executable)}${flags} -C ${quote(cwd)}`;
  // Keep custom profiles scoped to this launch, including the copyable fallback.
  const manual = path.win32.relative(path.win32.join(cwd, '.codex'), codexDir)
    ? `& { $previous = $env:CODEX_HOME; try { $env:CODEX_HOME = ${quote(codexDir)}; ${command} } finally { $env:CODEX_HOME = $previous } }`
    : command;
  return { executable, flags, cwd, codexDir, command: manual };
}

export async function openCodexCli(hook, options = {}) {
  const launch = await codexCliCommand(hook, options);
  if (!launch) throw new Error('当前 Codex 钩子状态不支持打开交互式 CLI，请重新检查。');
  const run = options.runFile || runFile;
  const { cwd } = launch;
  const env = { ...process.env, CODEX_HOME: launch.codexDir, ATS_CLI_PATH: launch.executable, ATS_CLI_FLAGS: launch.flags, ATS_CLI_CWD: cwd };
  if (env.TERM === 'dumb') delete env.TERM;
  const powershell = path.win32.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let response;
  try {
    response = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', LAUNCH],
      { cwd, env, windowsHide: true, timeout: 8000 });
  } catch (error) {
    throw new Error(error.killed ? '启动 Codex CLI 超时，请检查终端窗口' : `无法创建交互式终端（${error.code ?? 'PowerShell'}）`);
  }
  const [status, value] = response.stdout.trim().split(':');
  if (status === 'failed') throw new Error(`Windows 无法启动 Codex CLI（系统代码 ${value}）`);
  if (status === 'exited') throw new Error(`Codex CLI 启动后立即退出（退出码 ${value || '未知'}）`);
  if (status !== 'running' || !/^[1-9]\d*$/.test(value)) throw new Error('无法确认 Codex CLI 是否已启动');
  return { ok: true, pid: Number(value) };
}
