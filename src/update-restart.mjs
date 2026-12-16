import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { PROJECT_ROOT, RUNTIME_DIR } from './config.mjs';

async function startProgram(port, operation) {
  const args = ['--no-warnings', path.join(PROJECT_ROOT, 'bin', 'agent-title-sync.mjs'), 'ui', '--no-open', '--port', port, '--update-restart', operation];
  if (process.platform !== 'win32') {
    const child = spawn(process.execPath, args, { cwd: RUNTIME_DIR, detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
    child.unref();
    return child.pid;
  }
  const command = [process.execPath, ...args].map(value => '"' + value + '"').join(' ');
  const script = [
    "$ErrorActionPreference='Stop'",
    '$command=$env:ATS_RESTART_COMMAND',
    'Remove-Item Env:ATS_RESTART_COMMAND',
    '$variables=[string[]]@(Get-ChildItem Env: | ForEach-Object { $_.Name + "=" + $_.Value })',
    '$startup=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0; EnvironmentVariables=$variables}',
    '$result=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -OperationTimeoutSec 8 -Arguments @{CommandLine=$command; CurrentDirectory=$PWD.Path; ProcessStartupInformation=$startup}',
    'if ($result.ReturnValue -ne 0) {exit 1}',
    'Write-Output $result.ProcessId',
  ].join('; ');
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    cwd: RUNTIME_DIR, env: { ...process.env, ATS_RESTART_COMMAND: command }, timeout: 12000, windowsHide: true,
  });
  const pid = Number(stdout.trim());
  if (!Number.isInteger(pid) || pid < 1) throw new Error('未能确认管理台进程。');
  return pid;
}

export async function restartConsole(url, target, operation) {
  const pid = await startProgram(new URL(url).port || '80', operation);
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { throw new Error('管理台启动后意外退出。'); }
    let health;
    try {
      const response = await fetch(url + '/api/update/health', { signal: AbortSignal.timeout(1200), redirect: 'error' });
      if (response.ok) health = await response.json();
    } catch {}
    if (health?.pid === pid && health.operation === operation) {
      if (health.backgroundReady && health.version === target.version && health.commit && target.commit.startsWith(health.commit)) return;
      break;
    }
    await delay(250);
  }
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(pid, signal); } catch { break; }
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(100);
      try { process.kill(pid, 0); } catch { break; }
    }
    try { process.kill(pid, 0); } catch { break; }
  }
  throw new Error('管理台未通过重启检查。');
}
