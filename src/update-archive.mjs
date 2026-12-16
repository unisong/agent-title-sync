import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';

export const RELEASE_MANIFEST = '.agent-title-release.json';
export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_CONTENT_BYTES = 48 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const PROJECT = 'agent-title-sync';
const REQUIRED = ['package.json', 'bin/agent-title-sync.mjs', 'src/cli.mjs', 'src/web-ui.mjs', 'src/version.mjs', 'src/update-archive.mjs'];

function check(condition, reason = '安装包损坏或不是受支持的正式版 ZIP') {
  if (!condition) throw new Error(reason);
}

function validateName(name) {
  const parts = name.split('/');
  check(name.length <= 240 && parts.length <= 16 && parts.every(part =>
    /^[A-Za-z0-9_.-]+$/.test(part) && !part.endsWith('.') && !/^\.git$/i.test(part) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), '不支持文件路径「' + name.slice(0, 240) + '」，请检查是否有额外文件');
}

function readArchive(buffer) {
  check(Buffer.isBuffer(buffer) && buffer.length >= 62 && buffer.length <= MAX_ARCHIVE_BYTES);
  const end = buffer.length - 62;
  const commit = buffer.subarray(end + 22).toString();
  check(buffer.readUInt32LE(end) === 0x06054b50 && buffer.readUInt32LE(end + 4) === 0 &&
    buffer.readUInt16LE(end + 20) === 40 && /^[0-9a-f]{40}$/.test(commit));
  const count = buffer.readUInt16LE(end + 10);
  const central = buffer.readUInt32LE(end + 16);
  check(count > 0 && count <= MAX_ENTRIES && count === buffer.readUInt16LE(end + 8) && central + buffer.readUInt32LE(end + 12) === end);
  const files = new Map();
  const names = new Set();
  const folders = new Set();
  let local = 0;
  let offset = central;
  let total = 0;
  for (let index = 0; index < count; index++) {
    check(offset + 46 <= end && buffer.readUInt32LE(offset) === 0x02014b50 &&
      local + 30 <= central && buffer.readUInt32LE(local) === 0x04034b50 && buffer.readUInt32LE(offset + 42) === local);
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const checksum = buffer.readUInt32LE(offset + 16);
    const packed = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const length = buffer.readUInt16LE(offset + 28);
    const extra = buffer.readUInt16LE(offset + 30);
    const attributes = buffer.readUInt32LE(offset + 38);
    const nameStart = offset + 46;
    const dataStart = local + 30 + length + buffer.readUInt16LE(local + 28);
    check((flags & ~0x800) === 0 && [0, 8].includes(method) && buffer.readUInt32LE(offset + 32) === 0 &&
      nameStart + length + extra <= end && dataStart + packed <= central &&
      buffer.subarray(local + 6, local + 28).equals(buffer.subarray(offset + 8, offset + 30)));
    const raw = buffer.subarray(nameStart, nameStart + length);
    check(raw.equals(buffer.subarray(local + 30, local + 30 + length)));
    const entry = raw.toString('utf8');
    check(entry.startsWith(PROJECT + '/'));
    const directory = entry.endsWith('/');
    const name = entry.slice(PROJECT.length + 1).replace(/\/$/, '');
    check(directory ? attributes === 16 && packed === 0 && size === 0 && checksum === 0 && method === 0
      : [0, 0x81ed0000].includes(attributes));
    if (name) validateName(name);
    else check(index === 0 && entry === PROJECT + '/');
    check(!names.has(name.toLowerCase()), '安装包包含重复文件名');
    names.add(name.toLowerCase());
    if (name) check(folders.has(path.posix.parse(name).dir));
    if (directory) folders.add(name);
    else {
      total += size;
      check(total <= MAX_CONTENT_BYTES && size <= MAX_ARCHIVE_BYTES, '解压内容超过大小限制');
      const compressed = buffer.subarray(dataStart, dataStart + packed);
      let data = compressed;
      if (method === 8) {
        try { data = inflateRawSync(compressed, { maxOutputLength: size || 1 }); }
        catch { throw new Error('正式版 ZIP 文件解压失败'); }
      }
      check(data.length === size && crc32(data) === checksum, '安装包文件校验不通过');
      files.set(name, data);
    }
    local = dataStart + packed;
    offset = nameStart + length + extra;
  }
  check(offset === end && local === central);
  for (const folder of folders) check(!folder || [...files.keys()].some(name => name.startsWith(folder + '/')), '安装包包含未登记的目录');
  return { files, commit };
}

function readDirectory(root) {
  const files = new Map();
  let count = 0;
  let total = 0;
  function visit(name) {
    if (name) validateName(name);
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    check(++count <= MAX_ENTRIES && !stat.isSymbolicLink(), '安装目录含链接或额外文件，已保留原目录');
    if (stat.isDirectory()) {
      const children = fs.readdirSync(file);
      check(children.length > 0, '安装目录包含额外的空目录「' + name + '」，请先移出');
      for (const child of children) visit(name ? name + '/' + child : child);
    } else {
      total += stat.size;
      check(stat.isFile() && stat.nlink === 1 && stat.size <= MAX_ARCHIVE_BYTES && total <= MAX_CONTENT_BYTES, '安装目录含特殊文件或超出大小限制');
      files.set(name, fs.readFileSync(file));
    }
  }
  visit('');
  return files;
}

function parse(data) {
  try { return JSON.parse(data.toString('utf8')); }
  catch { throw new Error('安装清单或版本信息无法读取'); }
}

function manifest(files, commit) {
  check(REQUIRED.every(name => files.has(name)), '缺少正式版程序文件，请重新解压完整安装包');
  const pkg = parse(files.get('package.json'));
  check(pkg?.name === PROJECT && typeof pkg.version === 'string' && /^\d+\.\d+\.\d+$/.test(pkg.version) &&
    typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit), '安装包版本或提交号无效');
  check(pkg.titleSyncDataVersion === 2, '当前版本不支持此数据格式，请按发布说明手动迁移');
  const hashes = Object.create(null);
  for (const name of [...files.keys()].sort()) {
    if (name !== RELEASE_MANIFEST) hashes[name] = createHash('sha256').update(files.get(name)).digest('hex');
  }
  return JSON.stringify({ format: 1, name: PROJECT, version: pkg.version, commit, files: hashes }) + '\n';
}

export function createReleaseManifest(root, commit) {
  if (!Buffer.isBuffer(root)) return manifest(readDirectory(root), commit);
  const archive = readArchive(root);
  check(archive.commit === commit && !archive.files.has(RELEASE_MANIFEST), '打包提交号不一致或仓库中已有发布清单');
  return manifest(archive.files, commit);
}

function verify(files, expectedVersion, expectedCommit) {
  const saved = files.get(RELEASE_MANIFEST);
  check(saved, '缺少正式版清单，请手动安装带版本号的 ZIP');
  const { version, commit, files: expected } = parse(saved) || {};
  check(expectedVersion === undefined || version === expectedVersion, '安装包版本与目标版本不一致');
  check(expectedCommit === undefined || commit === expectedCommit, '安装包提交号与清单不一致');
  const current = manifest(files, commit);
  if (!saved.equals(Buffer.from(current))) {
    const actual = JSON.parse(current).files;
    const extra = Object.keys(actual).find(name => !Object.hasOwn(expected || {}, name));
    if (extra) throw new Error('安装目录新增了「' + extra + '」，请先将它移出再重试。');
    const changed = Object.keys(actual).find(name => actual[name] !== expected[name]);
    if (changed) throw new Error('「' + changed + '」有改动，请保留原目录并手动更新。');
    throw new Error('文件缺失或清单已改动，请保留原目录并手动更新。');
  }
  return { version, commit };
}

export function verifyInstallation(root, expectedVersion) {
  try {
    check(fs.existsSync(path.join(root, RELEASE_MANIFEST)), '缺少正式版清单，请手动安装带版本号的 ZIP');
    return verify(readDirectory(root), expectedVersion);
  } catch (error) {
    if (error.code) throw new Error('无法完整读取安装目录，请检查文件和目录权限');
    throw error;
  }
}

export function extractRelease(buffer, dest, expectedVersion) {
  const { files, commit } = readArchive(buffer);
  verify(files, expectedVersion, commit);
  try {
    check(fs.lstatSync(dest).isDirectory() && !fs.readdirSync(dest).length, '请使用空的临时目录解压');
    for (const [name, data] of files) {
      const file = path.join(dest, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { flag: 'wx', mode: name === 'bin/agent-title-sync.mjs' ? 0o755 : 0o644 });
    }
  } catch (error) {
    if (error.code) throw new Error('无法解压更新，请检查磁盘空间和目录权限');
    throw error;
  }
  return verifyInstallation(dest, expectedVersion);
}
