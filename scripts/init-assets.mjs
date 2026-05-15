import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function main() {
  const args = process.argv.slice(2);
  const targetRoot = path.resolve(args.find((arg) => !arg.startsWith('--')) ?? process.cwd());
  const onlyArg = readOption(args, '--only');
  const selected = onlyArg ? new Set(onlyArg.split(',').map((value) => value.trim()).filter(Boolean)) : null;

  const manifest = JSON.parse(await readFile(path.join(repoRoot, 'manifest.json'), 'utf8'));
  const packages = selected ? manifest.packages.filter((item) => selected.has(item.id)) : manifest.packages;
  if (selected && packages.length !== selected.size) {
    const found = new Set(packages.map((item) => item.id));
    const missing = [...selected].filter((id) => !found.has(id));
    throw new Error(`Unknown package id(s): ${missing.join(', ')}`);
  }

  const tempRoot = path.join(os.tmpdir(), `magic-resources-${Date.now()}`);
  await mkdir(tempRoot, { recursive: true });
  try {
    for (const [index, item] of packages.entries()) {
      const prefix = `[${index + 1}/${packages.length}]`;
      console.log(`${prefix} ${item.id} -> ${item.target}`);
      await extractPackage(item, targetRoot, tempRoot);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function extractPackage(item, targetRoot, tempRoot) {
  const archivePath = path.join(repoRoot, item.archive);
  await assertFile(archivePath);
  const actualHash = await hashFile(archivePath);
  if (actualHash !== item.sha256) {
    throw new Error(`Checksum mismatch for ${item.archive}`);
  }

  const targetPath = path.resolve(targetRoot, item.target);
  if (!isInside(targetRoot, targetPath)) {
    throw new Error(`Refusing to extract outside target root: ${targetPath}`);
  }
  await mkdir(targetPath, { recursive: true });

  const tarPath = path.join(tempRoot, `${item.id}.tar`);
  await pipeline(createReadStream(archivePath), createBrotliDecompress(), createWriteStream(tarPath));
  const tarResult = spawnSync('tar', ['-xf', tarPath, '-C', targetPath], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (tarResult.status !== 0) {
    throw new Error(`tar extraction failed for ${item.id}`);
  }
  await rm(tarPath, { force: true });
}

function readOption(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  return args[index + 1] ?? null;
}

async function assertFile(target) {
  const targetStat = await stat(target).catch(() => null);
  if (!targetStat?.isFile()) {
    throw new Error(`Missing archive: ${target}`);
  }
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function isInside(root, target) {
  const relative = path.relative(path.resolve(root), target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
