import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MAX_ARCHIVE_BYTES } from '../src/update-archive.mjs';
import { releaseInfo, describeRelease, downloadRelease } from '../src/update-release.mjs';

const repository = 'https://api.github.com/repos/unisong/agent-title-sync';
const releases = 'https://github.com/unisong/agent-title-sync/releases/';
const commit = 'a'.repeat(40);
const bytes = Buffer.from('release fixture');
const digest = createHash('sha256').update(bytes).digest('hex');
const asset = {
  name: 'agent-title-sync-v1.6.1.zip', state: 'uploaded', size: bytes.length, digest: 'sha256:' + digest,
  browser_download_url: releases + 'download/v1.6.1/agent-title-sync-v1.6.1.zip',
};
const release = { tag_name: 'v1.6.1', target_commitish: commit, assets: [asset] };
const installed = { commit, canUpdate: true };

function requestFor(metadata, download = assert.fail) {
  return async (url, options) => {
    if (url === repository + '/releases/latest') {
      assert.equal(options.redirect, 'error');
      return Response.json(metadata);
    }
    assert.equal(options.redirect, 'manual');
    return download(url);
  };
}

test('release metadata uses the project tag, commit and named ZIP from a stable release', async () => {
  const info = await releaseInfo(async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === repository + '/releases/latest') return Response.json({ ...release, target_commitish: 'main',
      html_url: 'https://example.invalid/', body: '## 更新\n- **修复** [显示](https://example.invalid/)' });
    assert.equal(url, repository + '/commits/v1.6.1');
    return Response.json({ sha: commit });
  });
  assert.equal(info.commit, commit);
  assert.equal(info.url, releases + 'tag/v1.6.1');
  assert.equal(info.downloadUrl, asset.browser_download_url);
  assert.equal(info.digest, digest);
  assert.equal(info.notes, '• 修复 显示');
  for (const flag of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.6.1-rc.1' }]) {
    await assert.rejects(releaseInfo(requestFor({ ...release, ...flag })), /正式版/);
  }
});

test('missing checksums, ambiguous assets and non-project downloads never enable installation', async () => {
  for (const assets of [[{ ...asset, digest: null }], [asset, asset], [{ ...asset, size: MAX_ARCHIVE_BYTES + 1 }],
    [{ ...asset, browser_download_url: asset.browser_download_url.replace('unisong/', 'other/') }]]) {
    const info = await releaseInfo(requestFor({ ...release, assets }));
    assert.equal(info.digest, undefined);
    assert.equal(describeRelease(info, '1.6.0', installed).installable, false);
    assert.ok(info.reason);
  }
});

test('a different commit or local edits distinguish development builds from current releases', async () => {
  const info = await releaseInfo(requestFor(release));
  assert.equal(describeRelease(info, '1.6.0', installed).installable, true);
  assert.equal(describeRelease(info, '1.6.0', { canUpdate: false }).installable, false);
  assert.equal(describeRelease(info, '1.6.1', installed).status, 'current');
  assert.equal(describeRelease(info, '1.6.2', installed).status, 'ahead');
  for (const patch of [{ modified: true }, { commit: 'b'.repeat(40) }]) {
    const local = describeRelease(info, '1.6.1', { ...installed, ...patch });
    assert.equal(local.status, 'development');
    assert.equal(local.installable, false);
  }
});

test('download follows only bounded HTTPS redirects to GitHub release hosts', async () => {
  const info = await releaseInfo(requestFor(release));
  const cdn = 'https://release-assets.githubusercontent.com/package';
  const download = location => downloadRelease(info, requestFor(release, url => {
    if (url === asset.browser_download_url) return Response.redirect(location);
    assert.equal(url, cdn);
    return new Response(bytes);
  }));
  assert.deepEqual(await download(cdn), bytes);
  for (const url of ['https://example.invalid/file', 'http://github.com/file', 'https://github.com:8080/file']) {
    await assert.rejects(download(url), /下载地址/);
  }
  await assert.rejects(download(asset.browser_download_url), /重定向次数/);
});

test('download rechecks the confirmed release and rejects oversized, truncated or corrupt content', async () => {
  const info = await releaseInfo(requestFor(release));
  await assert.rejects(downloadRelease(info, requestFor({ ...release, target_commitish: 'b'.repeat(40) })), /正式版已变化/);
  const download = content => downloadRelease(info, requestFor(release, () => new Response(content)));
  await assert.rejects(download(Buffer.alloc(bytes.length + 1)), /超过正式版大小/);
  await assert.rejects(download(bytes.subarray(1)), /下载不完整/);
  await assert.rejects(download(Buffer.alloc(bytes.length)), /SHA-256/);
});

test('GitHub connection failures retry once within the same timeout and still check the digest', async () => {
  const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  let firstSignal;
  const info = await releaseInfo(async (url, { signal }) => {
    if (firstSignal) {
      assert.equal(signal, firstSignal);
      return Response.json(release);
    }
    firstSignal = signal;
    throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  });
  for (const next of [bytes, Buffer.alloc(bytes.length), null]) {
    let attempts = 0;
    const download = downloadRelease(info, requestFor(release, () => {
      if (++attempts === 1 || !next) throw reset;
      return new Response(next);
    }));
    if (next === bytes) assert.deepEqual(await download, bytes);
    else await assert.rejects(download, next ? /SHA-256/ : /fetch failed/);
    assert.equal(attempts, 2);
  }
});
