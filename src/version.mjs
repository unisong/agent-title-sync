import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('./', import.meta.url));
const packageFile = new URL('../package.json', import.meta.url);

function readManifest() {
  try {
    const content = fs.readFileSync(packageFile, 'utf8');
    const { version } = JSON.parse(content);
    if (typeof version === 'string' && /^\d+\.\d+\.\d+[-+.\w]*$/.test(version)) return { version, content };
  } catch {}
  return null;
}

export const PACKAGE_VERSION = readManifest()?.version ?? 'unknown';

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
