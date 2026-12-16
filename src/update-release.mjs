import { createHash } from 'node:crypto';
import { latestRelease, releaseCommit, compareRelease, readFromGithub } from './version.mjs';
import { MAX_ARCHIVE_BYTES } from './update-archive.mjs';

const releases = 'https://github.com/unisong/agent-title-sync/releases/';
const allowedHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

function summary(body) {
  if (typeof body !== 'string') return '';
  const lines = body.slice(0, 8000).split(/\r?\n/);
  const bullets = lines.filter(line => /^\s*[-*+]\s+/.test(line));
  return (bullets.length ? bullets : lines).map(line => line.trim().replace(/^#+\s*/, '').replace(/\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\*\*|\x60/g, '').replace(/^[-*+]\s+/, '• ')).filter(Boolean).slice(0, 4).join('\n').slice(0, 480);
}

export async function releaseInfo(request = fetch) {
  const { latest, release } = await latestRelease(request);
  const tag = release.tag_name;
  const filename = 'agent-title-sync-v' + latest + '.zip';
  const url = releases + 'download/' + tag + '/' + filename;
  const assets = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.name === filename) : [];
  const asset = assets.length === 1 && assets[0];
  const valid = asset && asset.state === 'uploaded' && asset.browser_download_url === url &&
    Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_ARCHIVE_BYTES;
  const digest = valid && /^sha256:([0-9a-f]{64})$/i.exec(asset.digest)?.[1]?.toLowerCase();
  const commit = /^[0-9a-f]{40}$/.test(release.target_commitish) ? release.target_commitish : await releaseCommit(tag, request);
  return {
    tag, latest, commit, url: releases + 'tag/' + tag, notes: summary(release.body), checkedAt: Date.now(),
    ...(valid ? { downloadUrl: url, size: asset.size } : {}),
    ...(digest ? { digest } : { reason: '正式版缺少可校验的安装包，请查看发布说明。' }),
  };
}

export function describeRelease(info, version, installation) {
  if (!info) return;
  let status = compareRelease(version, info.latest);
  if (status === 'current' && (installation.modified || installation.commit && info.commit !== installation.commit)) status = 'development';
  const installable = status === 'update' && Boolean(info.digest) && installation.canUpdate;
  return { ...info, status, installable };
}

export async function downloadRelease(confirmed, request = fetch) {
  const release = await releaseInfo(request);
  if (!release.digest || ['tag', 'commit', 'digest', 'size'].some(field => release[field] !== confirmed[field])) {
    throw new Error('正式版已变化，请重新检查更新并确认。');
  }
  return readFromGithub(signal => downloadAsset(release, request, signal), 35000);
}

async function downloadAsset(release, request, signal) {
  let url = new URL(release.downloadUrl);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts.has(url.hostname)) {
      throw new Error('下载地址不属于 GitHub 正式版服务。');
    }
    const response = await request(url.href, { signal, redirect: 'manual', headers: { 'User-Agent': 'agent-title-sync' } });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
      await response.body?.cancel();
      url = new URL(response.headers.get('location'), url);
      continue;
    }
    if (!response.ok || !response.body) throw new Error('无法下载正式版，GitHub 返回 HTTP ' + response.status);
    const chunks = [];
    let received = 0;
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > release.size) throw new Error('下载的文件超过正式版大小。');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (received !== release.size || createHash('sha256').update(buffer).digest('hex') !== release.digest) {
      throw new Error('下载不完整或 SHA-256 校验不通过，已停止安装。');
    }
    return buffer;
  }
  throw new Error('GitHub 下载重定向次数过多。');
}
