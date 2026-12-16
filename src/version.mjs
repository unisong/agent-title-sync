import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('./', import.meta.url));
const packageFile = new URL('../package.json', import.meta.url);
const repositoryApi = 'https://api.github.com/repos/unisong/agent-title-sync';
const archiveCommit = '$Format:%h$';
const transientErrors = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT']);

function readManifest() {
  try {
    const content = fs.readFileSync(packageFile, 'utf8');
    const { version } = JSON.parse(content);
    if (typeof version === 'string' && /^\d+\.\d+\.\d+[-+.\w]*$/.test(version)) return { version, content };
  } catch {}
  return null;
}

export const PACKAGE_VERSION = readManifest()?.version ?? 'unknown';

export function readCommit() {
  if (/^[a-f0-9]{7,40}$/.test(archiveCommit)) return archiveCommit;
  const cwd = path.dirname(sourceDir);
  if (!fs.existsSync(path.join(cwd, '.git'))) return null;
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return null; }
}

export async function readFromGithub(read, timeout) {
  const signal = AbortSignal.timeout(timeout);
  try { return await read(signal); }
  catch (error) {
    if (signal.aborted || !transientErrors.has(error.cause?.code ?? error.code)) throw error;
    await delay(250);
    signal.throwIfAborted();
    return read(signal);
  }
}

function githubJson(route, request) {
  return readFromGithub(async signal => {
    const response = await request(repositoryApi + route, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agent-title-sync' }, signal, redirect: 'error',
    });
    if (!response.ok) {
      if (response.status === 404) throw new Error('暂未找到公开的正式版');
      if ([403, 429].includes(response.status)) throw new Error('GitHub 请求受限，请稍后再试');
      throw new Error('GitHub 返回 HTTP ' + response.status);
    }
    return response.json();
  }, 6000);
}

export async function latestRelease(request = fetch) {
  const release = await githubJson('/releases/latest', request);
  const tag = release?.tag_name;
  const latest = typeof tag === 'string' ? /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1] : null;
  if (!latest || release.draft || release.prerelease) throw new Error('无法识别 GitHub 正式版');
  return { latest, release };
}

export async function releaseCommit(tag, request = fetch) {
  if (!/^v?\d+\.\d+\.\d+$/.test(tag)) throw new Error('无法识别版本标签');
  const result = await githubJson('/commits/' + tag, request);
  if (!/^[a-f0-9]{40}$/.test(result?.sha)) throw new Error('无法核实正式版提交');
  return result.sha;
}

export function compareRelease(version, latest) {
  const local = /^(\d+\.\d+\.\d+)(-[^+]+)?(?:\+.+)?$/.exec(version);
  if (!local) throw new Error('无法读取本机版本');
  const difference = latest.localeCompare(local[1], 'en', { numeric: true });
  const newer = difference > 0 || (difference === 0 && Boolean(local[2]));
  return newer ? 'update' : difference < 0 ? 'ahead' : 'current';
}

export async function checkRelease(version, request = fetch) {
  const { latest } = await latestRelease(request);
  return { latest, status: compareRelease(version, latest) };
}

export function readLocalVersion() {
  const manifest = readManifest();
  if (!manifest) return null;
  try {
    const hash = createHash('sha256').update(manifest.content);
    const files = fs.readdirSync(sourceDir, { recursive: true }).filter(file => file.endsWith('.mjs')).sort();
    for (const file of files) {
      hash.update('\0' + file.split(path.sep).join('/') + '\0').update(fs.readFileSync(path.join(sourceDir, file)));
    }
    return { version: manifest.version, fingerprint: hash.digest('hex').slice(0, 10) };
  } catch {
    return null;
  }
}
