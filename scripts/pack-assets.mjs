import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createBrotliCompress, constants as zlibConstants } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const defaultCardforgerRoot = path.resolve(repoRoot, '..', 'cardforger');
const cardforgerRoot = path.resolve(process.env.CARDFORGER_ROOT ?? defaultCardforgerRoot);
const resourcesRoot = path.join(cardforgerRoot, 'resources');
const archivesRoot = path.join(repoRoot, 'archives');
const tempRoot = path.join(repoRoot, '.tmp', 'pack');
const frameArchiveMode = normalizeFrameArchiveMode(process.env.FRAME_ARCHIVE_MODE ?? 'archive');

const TEXT_HEAVY_QUALITY = 11;
const IMAGE_HEAVY_QUALITY = 9;

async function main() {
  await assertDirectory(resourcesRoot, 'resources root');
  await rm(archivesRoot, { recursive: true, force: true });
  await rm(tempRoot, { recursive: true, force: true });
  await mkdir(archivesRoot, { recursive: true });
  await mkdir(tempRoot, { recursive: true });

  const packages = await buildPackageList();
  const manifestPackages = [];
  for (const [index, item] of packages.entries()) {
    const prefix = `[${index + 1}/${packages.length}]`;
    console.log(`${prefix} ${item.id}`);
    const result = await packPackage(item);
    manifestPackages.push(result);
  }

  const manifest = {
    version: 1,
    archiveFormat: 'tar.br',
    strategy: {
      frames: frameArchiveMode === 'archive' ? 'archive-by-family' : 'direct-lfs-managed-outside-archives',
      smallSymbols: 'archive',
      cardImages: 'archive-by-category',
    },
    generatedAt: new Date().toISOString(),
    packages: manifestPackages,
  };
  await writeFile(path.join(repoRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await rm(tempRoot, { recursive: true, force: true });
}

async function buildPackageList() {
  const list = [];
  const addDirectory = async (id, source, target, quality = IMAGE_HEAVY_QUALITY) => {
    if (!(await exists(source))) return;
    const metrics = await collectMetrics(source);
    if (metrics.fileCount === 0) return;
    list.push({ id, source, target, quality, entries: ['.'], metrics });
  };
  const addRootFiles = async (id, source, target, quality = TEXT_HEAVY_QUALITY) => {
    if (!(await exists(source))) return;
    const files = await rootFiles(source);
    if (files.length === 0) return;
    const metrics = await collectMetrics(source, files);
    list.push({ id, source, target, quality, entries: files, metrics });
  };

  await addDirectory('core', path.join(resourcesRoot, 'core'), 'public', TEXT_HEAVY_QUALITY);
  await addDirectory('fonts-runtime', path.join(resourcesRoot, 'fonts'), 'public/fonts', IMAGE_HEAVY_QUALITY);
  await addDirectory('data-fonts', path.join(resourcesRoot, 'data', 'fonts'), 'public/data/fonts', IMAGE_HEAVY_QUALITY);
  await addDirectory('data-images-site', path.join(resourcesRoot, 'data', 'images', 'site'), 'public/data/images/site', TEXT_HEAVY_QUALITY);

  // data/images/cardImages is split by category to keep updates local to one card-image family.
  await addRootFiles('data-images-cardImages-root', path.join(resourcesRoot, 'data', 'images', 'cardImages'), 'public/data/images/cardImages', IMAGE_HEAVY_QUALITY);
  for (const dir of await childDirectories(path.join(resourcesRoot, 'data', 'images', 'cardImages'))) {
    await addDirectory(`data-images-cardImages-${safeId(dir)}`, path.join(resourcesRoot, 'data', 'images', 'cardImages', dir), `public/data/images/cardImages/${dir}`, IMAGE_HEAVY_QUALITY);
  }

  await addRootFiles('img-root', path.join(resourcesRoot, 'img'), 'public/img', TEXT_HEAVY_QUALITY);
  // Symbol/watermark directories have many small SVG-ish files; archive them to avoid thousands of LFS pointers.
  for (const name of ['manaSymbols', 'setSymbols', 'watermarks', 'tutorial', 'samples']) {
    const quality = name === 'manaSymbols' || name === 'setSymbols' || name === 'watermarks' ? TEXT_HEAVY_QUALITY : IMAGE_HEAVY_QUALITY;
    await addDirectory(`img-${name}`, path.join(resourcesRoot, 'img', name), `public/img/${name}`, quality);
  }
  await addDirectory('data-site-samples', path.join(resourcesRoot, 'img', 'samples'), 'public/data/site/images/samples', IMAGE_HEAVY_QUALITY);

  if (frameArchiveMode === 'archive') {
    // PNG/JPG-heavy frame assets are split by frame family. This keeps initialization fast while making family-level updates cheap.
    await addRootFiles('img-frames-root', path.join(resourcesRoot, 'img', 'frames'), 'public/img/frames', TEXT_HEAVY_QUALITY);
    for (const family of await childDirectories(path.join(resourcesRoot, 'img', 'frames'))) {
      await addDirectory(`img-frames-${safeId(family)}`, path.join(resourcesRoot, 'img', 'frames', family), `public/img/frames/${family}`, IMAGE_HEAVY_QUALITY);
    }
  } else {
    console.log('Skipping img/frames archives because FRAME_ARCHIVE_MODE=skip.');
  }

  await addDirectory('gallery-img', path.join(cardforgerRoot, 'src', 'app', 'gallery', 'img'), 'public/gallery/img', IMAGE_HEAVY_QUALITY);
  return list;
}

async function packPackage(item) {
  const archiveName = `${item.id}.tar.br`;
  const archivePath = path.join(archivesRoot, archiveName);
  const tarPath = path.join(tempRoot, `${item.id}.tar`);

  const tarResult = spawnSync('tar', ['-cf', tarPath, '-C', item.source, ...item.entries], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (tarResult.status !== 0) {
    throw new Error(`tar failed for ${item.id}`);
  }

  const compressor = createBrotliCompress({
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: item.quality,
      [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
    },
  });
  await pipeline(createReadStream(tarPath), compressor, createWriteStream(archivePath));
  const archiveStat = await stat(archivePath);
  const sha256 = await hashFile(archivePath);
  await rm(tarPath, { force: true });

  return {
    id: item.id,
    archive: toPosix(path.relative(repoRoot, archivePath)),
    target: toPosix(item.target),
    quality: item.quality,
    fileCount: item.metrics.fileCount,
    sourceBytes: item.metrics.bytes,
    archiveBytes: archiveStat.size,
    sha256,
  };
}

async function collectMetrics(root, entries = ['.']) {
  let fileCount = 0;
  let bytes = 0;
  for (const entry of entries) {
    const absolute = path.join(root, entry);
    const entryStat = await stat(absolute);
    if (entryStat.isDirectory()) {
      for await (const file of walkFiles(absolute)) {
        const fileStat = await stat(file);
        fileCount += 1;
        bytes += fileStat.size;
      }
    } else if (entryStat.isFile()) {
      fileCount += 1;
      bytes += entryStat.size;
    }
  }
  return { fileCount, bytes };
}

async function* walkFiles(root) {
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(absolute);
    } else if (entry.isFile()) {
      yield absolute;
    }
  }
}

async function rootFiles(root) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
}

async function childDirectories(root) {
  if (!(await exists(root))) return [];
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function assertDirectory(target, label) {
  const targetStat = await stat(target).catch(() => null);
  if (!targetStat?.isDirectory()) {
    throw new Error(`Missing ${label}: ${target}`);
  }
}

function safeId(value) {
  return value.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '');
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function normalizeFrameArchiveMode(value) {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'archive' || normalized === 'skip') return normalized;
  throw new Error(`Unsupported FRAME_ARCHIVE_MODE: ${value}. Use "archive" or "skip".`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
