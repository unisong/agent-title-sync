import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function until(check) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('Timed out waiting for the local service to update');
}

function fixture(context, entry) {
  const root = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(root, 'ats-refresh-'));
  const source = path.join(home, 'src');
  const project = fileURLToPath(new URL('../src', import.meta.url));
  for (const file of fs.readdirSync(project, { recursive: true }).filter(name => name.endsWith('.mjs'))) {
    const target = path.join(source, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, fs.readFileSync(path.join(project, file)));
  }
  const manifest = path.join(home, 'package.json');
  const release = version => fs.writeFileSync(manifest, JSON.stringify({ version, type: 'module' }));
  release('1.0.0');
  const engine = path.join(source, 'engine.mjs');
  const original = fs.readFileSync(engine, 'utf8');
  fs.writeFileSync(engine, original.replace('export function startReconciliation()', 'function originalReconciliation()') + `
    import { PACKAGE_VERSION as version } from './version.mjs';
    export function startReconciliation() {
      fs.appendFileSync('polls.txt', 'start ' + version + '\\n');
      return async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        fs.appendFileSync('polls.txt', 'stop ' + version + '\\n');
      };
    }
  `);
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', entry], {
    cwd: home, windowsHide: true, timeout: 15000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
      LOCALAPPDATA: home, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const exit = once(child, 'close');
  context.after(async () => {
    if (child.exitCode == null) child.kill();
    await exit;
    assert.equal(path.dirname(fs.realpathSync(home)), root);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const polls = () => fs.existsSync(path.join(home, 'polls.txt')) ? fs.readFileSync(path.join(home, 'polls.txt'), 'utf8').trim().split('\n') : [];
  return { home, source, release, child, polls, async stop() {
    child.stdin.end();
    assert.deepEqual(await exit, [0, null], errors);
  } };
}

test('MCP keeps the same stdio stream across failed and successful updates and drains in-flight calls', async context => {
  const { home, source, release, child, polls, stop } = fixture(context, `
    import { startMcpServer } from './src/mcp-server.mjs';
    startMcpServer({ intervalMs: 30 });
  `);
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const reportFile = path.join(home, '.agent-title-sync', 'runtime', 'service-mcp-' + child.pid + '.json');
  const reportedVersion = () => JSON.parse(fs.readFileSync(reportFile, 'utf8')).version;
  const read = async () => JSON.parse((await output.next()).value);
  function write(id, method = 'initialize', framed = false) {
    const body = JSON.stringify({ jsonrpc: '2.0', id, method });
    child.stdin.write(framed ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : body + '\n');
  }
  write(1);
  assert.equal((await read()).result.serverInfo.version, '1.0.0');
  assert.equal(reportedVersion(), '1.0.0');
  const module = path.join(source, 'mcp-server.mjs');
  const original = fs.readFileSync(module, 'utf8');
  fs.writeFileSync(module, 'export const partial =');
  await until(() => fs.existsSync(path.join(home, '.agent-title-sync', 'events.jsonl')));
  write(2);
  assert.equal((await read()).result.serverInfo.version, '1.0.0');
  assert.equal(reportedVersion(), '1.0.0');
  assert.deepEqual(polls(), ['start 1.0.0']);
  release('1.0.1');
  fs.writeFileSync(module, original.replace('export async function handleMcpRequest(', 'async function originalRequest(') + `
    import fs from 'node:fs';
    export async function handleMcpRequest(message) {
      if (message.id === 6) process.exit(1);
      if (message.id === 3) {
        fs.writeFileSync('started', '');
        while (!fs.existsSync('release')) await new Promise(resolve => setTimeout(resolve, 10));
      }
      return originalRequest(message);
    }
  `);
  async function waitForVersion(version) {
    await until(async () => {
      write(8);
      return (await read()).result.serverInfo.version === version;
    });
  }
  await waitForVersion('1.0.1');
  assert.equal(reportedVersion(), '1.0.1');
  write(3);
  await until(() => fs.existsSync(path.join(home, 'started')));
  release('1.0.2');
  await waitForVersion('1.0.2');
  write(4, 'initialize', true);
  const header = (await output.next()).value;
  assert.match(header, /^Content-Length: \d+$/);
  assert.equal((await output.next()).value, '');
  fs.writeFileSync(path.join(home, 'release'), '');
  const body = (await output.next()).value;
  const response = JSON.parse(body.slice(0, Number(header.split(':')[1])));
  assert.equal(response.result.serverInfo.version, '1.0.2');
  const delayed = JSON.parse(body.slice(Number(header.split(':')[1])));
  assert.equal(delayed.id, 3);
  assert.equal(delayed.result.serverInfo.version, '1.0.1');
  write(5, 'ping');
  assert.deepEqual(await read(), { jsonrpc: '2.0', id: 5, result: {} });
  write(6);
  assert.equal((await read()).error.code, -32603);
  await waitForVersion('1.0.2');
  write(7);
  assert.equal((await read()).result.serverInfo.version, '1.0.2');
  assert.equal(reportedVersion(), '1.0.2');
  await stop();
  assert.equal(fs.existsSync(reportFile), false);
  assert.deepEqual(polls(), ['start 1.0.0', 'stop 1.0.0', 'start 1.0.1', 'stop 1.0.1', 'start 1.0.2',
    'start 1.0.0', 'stop 1.0.0', 'start 1.0.2', 'stop 1.0.2']);
});

test('a console background poller updates on source changes even without a version bump', async context => {
  const { source, polls, stop } = fixture(context, `
    import { startReloadableReconciliation } from './src/version-watch.mjs';
    const stop = startReloadableReconciliation({ intervalMs: 30 });
    process.stdin.once('end', stop);
    process.stdin.resume();
  `);
  await until(() => polls().length > 0);
  const engine = path.join(source, 'engine.mjs');
  fs.writeFileSync(engine, fs.readFileSync(engine, 'utf8').replace("'start ' + version", "'changed ' + version"));
  await until(() => polls().includes('changed 1.0.0'));
  await stop();
  assert.deepEqual(polls(), ['start 1.0.0', 'stop 1.0.0', 'changed 1.0.0', 'stop 1.0.0']);
});

test('health checks count only live services in the current installation and track a reloaded background', async context => {
  const { home, child, release, stop } = fixture(context, `
    import { createInterface } from 'node:readline';
    import { startReloadableReconciliation } from './src/version-watch.mjs';
    import { serviceHealth } from './src/service-health.mjs';
    import { readLocalVersion } from './src/version.mjs';
    const version = readLocalVersion();
    const close = startReloadableReconciliation({ intervalMs: 30 });
    createInterface({ input: process.stdin }).on('line', () => console.log(JSON.stringify(serviceHealth(version)))).once('close', close);
  `);
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const check = async () => {
    child.stdin.write('read\n');
    return JSON.parse((await output.next()).value);
  };
  const runtime = path.join(home, '.agent-title-sync', 'runtime');
  const web = path.join(runtime, 'service-web-' + child.pid + '.json');
  assert.equal((await check()).backgroundReady, true);
  const record = JSON.parse(fs.readFileSync(web, 'utf8'));
  const report = patch => fs.writeFileSync(path.join(runtime, 'service-mcp-' + process.pid + '.json'),
    JSON.stringify({ ...record, role: 'mcp', pid: process.pid, ...patch }));
  report({ at: Date.now() - 600000 });
  assert.match((await check()).mcp, /未收到/);
  report({ root: path.join(home, 'other') });
  assert.match((await check()).notice, /其他安装目录/);
  report({});
  assert.match((await check()).mcp, /1\/1/);
  release('1.0.1');
  await until(() => JSON.parse(fs.readFileSync(web, 'utf8')).version === '1.0.1');
  const changed = await check();
  assert.equal(changed.backgroundReady, false);
  assert.match(changed.background, /重启/);
  assert.match(changed.mcp, /0\/1/);
  await stop();
  assert.equal(fs.existsSync(web), false);
});
