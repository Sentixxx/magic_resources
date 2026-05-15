# Magic Resources

Runtime asset bundles for CardForger.

Large resources are stored in Git LFS. The default layout favors initialization
speed and fewer Git objects, so most resource groups are stored as `.tar.br`
archives instead of individual files.

## Packaging Strategy

- `img/frames` contains many PNG/JPG files.
  - If the priority is single-file updates, keep those files directly in Git LFS.
  - If the priority is initialization speed and reducing file count, package by
    frame family, for example `img-frames-m15.tar.br`.
  - This repository defaults to the frame-family archive mode.
- `img/setSymbols`, `img/watermarks`, and `img/manaSymbols` contain many SVG or
  small files. They are compressed into archives before being stored in Git LFS.
  Direct LFS for these paths creates too many small pointers and slows
  checkout/clone.
- `data/images/cardImages` is packaged by subdirectory/category.
- Other runtime groups such as fonts, core icons, gallery images, and site
  backgrounds are packaged separately.

The archive split is:

- `img/frames/<family>` is packaged per frame family.
- `img/manaSymbols`, `img/setSymbols`, `img/watermarks`, `img/tutorial`, and
  `img/samples` are separate packages.
- `data/images/cardImages/<family>` is packaged per family.
- Fonts, core icons, gallery images, and site backgrounds are separate packages.

The archives extract directly into the CardForger public runtime paths.

## Initialize Assets

From this repository:

```powershell
node scripts/init-assets.mjs D:\path\to\cardforger
```

That writes assets into paths such as:

- `public/img/frames/...`
- `public/img/manaSymbols/...`
- `public/data/images/...`
- `public/fonts/...`
- `public/gallery/img/...`

Install Git LFS before cloning or pulling this repository:

```powershell
git lfs install
git lfs pull
```

## Repack Assets

From this repository, point the packer at a local CardForger checkout that has
the ignored `resources/` bundle available:

```powershell
$env:CARDFORGER_ROOT="D:\path\to\cardforger"
node scripts/pack-assets.mjs
```

The packer uses:

- `.tar.br` archives for solid compression.
- Brotli quality `11` for SVG/text-heavy or small-file packages.
- Brotli quality `9` for PNG/JPEG-heavy packages, where quality `11` has very
  small gains but much higher runtime.

To skip frame archives because you are managing `img/frames` as direct Git LFS
files, run:

```powershell
$env:FRAME_ARCHIVE_MODE="skip"
node scripts/pack-assets.mjs
```

Do not mix direct frame files and frame-family archives for the same release
unless the initializer and manifest are updated intentionally.
