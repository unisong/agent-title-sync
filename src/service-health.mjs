import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, PROJECT_ROOT, RUNTIME_DIR } from './config.mjs';
import { readLocalVersion } from './version.mjs';

const heartbeatMs = 45000;
const filename = (role, pid) => 'service-' + role + '-' + pid + '.json';
const services = new Map();

export function reportService(role, initial) {
  const file = path.join(RUNTIME_DIR, filename(role, process.pid));
  const record = { role, pid: process.pid, root: PROJECT_ROOT, hostFingerprint: initial?.fingerprint };
  const active = services.get(role) ?? new Set();
  services.set(role, active);
  function publish() {
    if (Array.from(active).at(-1) !== publish) return;
    try { atomicWriteJson(file, { ...record, at: Date.now() }); } catch {}
  }
  function update(version) {
    record.version = version?.version;
    record.fingerprint = version?.fingerprint;
    publish();
  }
  active.add(publish);
  update(initial);
  const timer = setInterval(publish, heartbeatMs).unref();
  return {
    update,
    stop() {
      clearInterval(timer);
      active.delete(publish);
      if (active.size) return Array.from(active).at(-1)();
      services.delete(role);
      try { fs.unlinkSync(file); } catch {}
    },
  };
}

function liveReports() {
  const reports = [];
  let files;
  try { files = fs.readdirSync(RUNTIME_DIR); } catch { return reports; }
  for (const file of files) {
    if (!/^service-(web|mcp)-[1-9]\d*\.json$/.test(file)) continue;
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, file), 'utf8'));
      if (!Number.isSafeInteger(entry.pid) || file !== filename(entry.role, entry.pid) || !Number.isFinite(entry.at) ||
          !path.isAbsolute(entry.root) || Date.now() - entry.at > heartbeatMs * 3 || entry.at > Date.now() + 5000) continue;
      process.kill(entry.pid, 0);
      reports.push(entry);
    } catch {}
  }
  return reports;
}

export function serviceHealth(running) {
  const disk = readLocalVersion();
  const reports = liveReports();
  const sameRoot = entry => !path.relative(PROJECT_ROOT, entry.root);
  const matches = entry => Boolean(disk && entry?.fingerprint === disk.fingerprint && entry.version === disk.version);
  const web = reports.find(entry => entry.role === 'web' && entry.pid === process.pid && sameRoot(entry));
  const backgroundReady = matches(web) && matches(running) && services.has('web');
  const background = !web ? '未收到报告' : !matches(web) ? '等待加载本机版本' : !matches(running) ? '已切换，请重启面板' : '版本一致';
  const connections = reports.filter(entry => entry.role === 'mcp');
  const local = connections.filter(sameRoot);
  const other = connections.length - local.length;
  const current = local.filter(matches).length;
  const mcp = local.length ? '已上报的连接中 ' + current + '/' + local.length + ' 版本一致' : '未收到本目录的连接报告';
  const notes = [];
  if (other) notes.push('另有 ' + other + ' 个 MCP 连接使用其他安装目录，请核对启动路径。');
  if (local.length !== current) notes.push('后台切换约需 40 秒，仍不一致时请重连 MCP。');
  if (local.some(entry => entry.hostFingerprint !== entry.fingerprint)) notes.push('如更新涉及 MCP 通信层，请重连 MCP。');
  if (!local.length) notes.push('如已接入 MCP，请重新连接后核对。');
  if (!matches(running) || local.some(entry => entry.hostFingerprint !== disk?.fingerprint)) notes.push('更新后请重载常驻插件。');
  return { backgroundReady, background, mcp, notice: notes.join(' ') };
}
