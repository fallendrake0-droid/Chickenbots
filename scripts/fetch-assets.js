#!/usr/bin/env node
'use strict';

/**
 * Download the dashboard's dashboard image assets. Manual, never at runtime.
 *
 *   node scripts/fetch-assets.js               # everything that is missing
 *   node scripts/fetch-assets.js --kind=icons,emoji
 *   node scripts/fetch-assets.js --force       # re-download everything
 *   node scripts/fetch-assets.js --list        # print the catalogue, download nothing
 *
 * Why a script: the dashboard's CSP is `img-src 'self' data:`, so every image
 * has to be served from `public/img/`. Remote URLs are blocked, and loosening
 * the CSP to allow a CDN would undo the hardening from part I.
 *
 * Licensing (see public/img/ATTRIBUTION.md, written by this script):
 *   - Lucide (ISC) and Twemoji (CC-BY 4.0) are safe to commit and are committed.
 *   - Minecraft textures are (c) Mojang and are NOT redistributable, so
 *     `public/img/items`, `public/img/blocks` and `public/img/entity` are
 *     gitignored. Running this script fetches them for a local dashboard.
 *
 * Each entry records the canonical URL, the licence and the sha256 of the file
 * that was written, in `public/img/manifest.json`. The dashboard fetches that
 * manifest and only renders an <img> for a file the server can actually serve;
 * anything missing falls back to the inline `icon()` SVG.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const os = require('os');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const IMG_DIR = path.join(ROOT, 'src', 'dashboard', 'public', 'img');
const MANIFEST = path.join(IMG_DIR, 'manifest.json');

const LUCIDE_VERSION = '0.469.0';
const TWEMOJI_VERSION = '14.0.2';
const MC_VERSION = '1.21';

const lucide = (name) => ({
  name,
  kind: 'icons',
  file: `${name}.svg`,
  url: `https://cdn.jsdelivr.net/npm/lucide-static@${LUCIDE_VERSION}/icons/${name}.svg`,
  licence: 'ISC (Lucide)',
  // Registry mirror, used when the CDN is unreachable (offline CI, an
  // allow-listed network). Same bytes, same version.
  npm: { pkg: 'lucide-static', version: LUCIDE_VERSION, path: `icons/${name}.svg` }
});

const twemoji = (code, name) => ({
  name: name || code,
  kind: 'emoji',
  file: `${code}.svg`,
  url: `https://cdn.jsdelivr.net/gh/twitter/twemoji@${TWEMOJI_VERSION}/assets/svg/${code}.svg`,
  licence: 'CC-BY 4.0 (Twemoji, Twitter/X)',
  npm: { pkg: '@twemoji/svg', version: '15.0.0', path: `${code}.svg` }
});

const item = (name) => ({
  name,
  kind: 'items',
  file: `${name}.png`,
  url: `https://assets.mcasset.cloud/${MC_VERSION}/assets/minecraft/textures/item/${name}.png`,
  licence: 'Mojang proprietary (not redistributable; local use only)'
});

const block = (name) => ({
  name,
  kind: 'blocks',
  file: `${name}.png`,
  url: `https://assets.mcasset.cloud/${MC_VERSION}/assets/minecraft/textures/block/${name}.png`,
  licence: 'Mojang proprietary (not redistributable; local use only)'
});

const entity = (name, file) => ({
  name,
  kind: 'entity',
  file: file || `${name}.png`,
  url: `https://assets.mcasset.cloud/${MC_VERSION}/assets/minecraft/textures/entity/${name}.png`,
  licence: 'Mojang proprietary (not redistributable; local use only)'
});

const ICON_NAMES = [
  'pickaxe', 'axe', 'sword', 'shield', 'heart', 'utensils', 'wheat', 'fish',
  'compass', 'map-pin', 'hammer', 'package', 'activity', 'terminal', 'settings',
  'wifi-off', 'box', 'layers', 'triangle-alert'
];

const EMOJI = [
  ['1f414', 'chicken'], ['1f413', 'rooster'], ['26cf', 'pick'], ['1fa93', 'axe'],
  ['2694', 'swords'], ['1f6e1', 'shield'], ['1f356', 'meat'], ['1f35e', 'bread'],
  ['1f34e', 'apple'], ['1f48e', 'gem'], ['1f3a3', 'fishing'], ['1f9ed', 'compass'],
  ['1f5fa', 'map'], ['1f525', 'fire'], ['1f30a', 'water'], ['1f4e6', 'package'],
  ['1f3e0', 'house'], ['26a0', 'warning'], ['2705', 'success'], ['274c', 'failure']
];

const ITEMS = [
  'diamond_pickaxe', 'iron_pickaxe', 'stone_axe', 'iron_sword', 'bread',
  'cooked_beef', 'golden_apple', 'emerald', 'string', 'iron_ingot', 'coal',
  'diamond', 'wheat', 'fishing_rod', 'map', 'bucket', 'water_bucket',
  'iron_helmet', 'book', 'compass_00', 'clock_00'
];

const BLOCKS = [
  'stone', 'dirt', 'grass_block_side', 'oak_log', 'gravel', 'sand', 'iron_ore',
  'diamond_ore', 'coal_ore', 'lava_still', 'water_still', 'crafting_table_front',
  'furnace_front', 'farmland', 'wheat_stage7', 'cobblestone', 'oak_planks', 'torch'
];

const ASSET_CATALOGUE = Object.freeze([
  ...ICON_NAMES.map(lucide),
  ...EMOJI.map(([code, name]) => twemoji(code, name)),
  ...ITEMS.map(item),
  ...BLOCKS.map(block),
  entity('chest/normal', 'chest_normal.png'),
  entity('villager/profession/fisherman', 'villager_fisherman.png')
].map((entry) => Object.freeze({ ...entry, path: `/img/${entry.kind}/${entry.file}` })));

const KINDS = ['icons', 'emoji', 'items', 'blocks', 'entity'];

/** Minecraft textures are not redistributable: keep them out of git. */
const GITIGNORED_KINDS = new Set(['items', 'blocks', 'entity']);

function parseArgs(argv) {
  const options = { kinds: KINDS.slice(), force: false, list: false, quiet: false };
  for (const arg of argv) {
    if (arg === '--force') options.force = true;
    else if (arg === '--list') options.list = true;
    else if (arg === '--quiet') options.quiet = true;
    else if (arg.startsWith('--kind=')) {
      const wanted = arg.slice('--kind='.length).split(',').map((kind) => kind.trim()).filter(Boolean);
      const unknown = wanted.filter((kind) => !KINDS.includes(kind));
      if (unknown.length) throw new Error(`unknown kind(s): ${unknown.join(', ')} (known: ${KINDS.join(', ')})`);
      options.kinds = wanted;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

function download(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error(`too many redirects for ${url}`));
    const request = https.get(url, {
      timeout: 20000,
      headers: { 'user-agent': 'chickenbots-fetch-assets/1.0', accept: 'image/png,image/svg+xml,*/*' }
    }, (response) => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        const next = new URL(response.headers.location, url).toString();
        download(next, redirects + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`HTTP ${status} for ${url}`));
        return;
      }
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        contentType: String(response.headers['content-type'] || '')
      }));
    });
    request.on('timeout', () => request.destroy(new Error(`timed out fetching ${url}`)));
    request.on('error', reject);
  });
}

// ---- npm fallback -------------------------------------------------------

const tarballCache = new Map();

function downloadTarball(pkg, version) {
  const key = `${pkg}@${version}`;
  if (tarballCache.has(key)) return tarballCache.get(key);
  const promise = (async () => {
    const meta = await download(`https://registry.npmjs.org/${pkg.replace('/', '%2f')}/${version}`);
    const parsed = JSON.parse(meta.buffer.toString('utf8'));
    const tarball = await download(parsed.dist.tarball);
    return tarball.buffer;
  })();
  tarballCache.set(key, promise);
  return promise;
}

/** Minimal tar reader: enough for the flat, gzip-compressed npm tarballs. */
function extractFromTarball(gzBuffer, wantedPath) {
  const tar = zlib.gunzipSync(gzBuffer);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    if (!name) break;
    const sizeField = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (name === wantedPath) return Buffer.from(body);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

function looksLikeImage(buffer, contentType, kind) {
  if (!buffer || buffer.length < 32) return false;
  if (kind === 'icons' || kind === 'emoji') {
    const head = buffer.subarray(0, 200).toString('utf8');
    if (!contentType.includes('svg') && !/<svg[\s>]/i.test(head)) return false;
    return /<svg[\s>]/i.test(buffer.toString('utf8', 0, Math.min(buffer.length, 4096)));
  }
  // PNG signature; reject an HTML error page that answered 200.
  return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
}

async function fetchEntry(entry) {
  let lastError = null;
  try {
    const fetched = await download(entry.url);
    if (!looksLikeImage(fetched.buffer, fetched.contentType, entry.kind)) {
      throw new Error(`unexpected content (${fetched.contentType || 'no type'}) for ${entry.url}`);
    }
    return { buffer: fetched.buffer, source: entry.url };
  } catch (err) {
    lastError = err;
  }
  if (entry.npm) {
    try {
      const tarball = await downloadTarball(entry.npm.pkg, entry.npm.version);
      // npm tarballs wrap everything in a top-level `package/` directory.
      const file = extractFromTarball(tarball, `package/${entry.npm.path}`);
      if (!file) throw new Error(`${entry.npm.path} is not in ${entry.npm.pkg}@${entry.npm.version}`);
      if (!looksLikeImage(file, '', entry.kind)) throw new Error(`npm copy of ${entry.name} is not an image`);
      return {
        buffer: file,
        source: `https://registry.npmjs.org/${entry.npm.pkg}/-/${entry.npm.pkg.split('/').pop()}-${entry.npm.version}.tgz#${entry.npm.path}`
      };
    } catch (npmError) {
      lastError = new Error(`${lastError.message}; npm fallback failed: ${npmError.message}`);
    }
  }
  throw lastError;
}

function sha256(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }

function readManifest() {
  try {
    const parsed = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    return Array.isArray(parsed.assets) ? parsed : { version: 1, assets: [] };
  } catch (_) {
    return { version: 1, assets: [] };
  }
}

function writeAttribution(manifest) {
  const byLicence = new Map();
  for (const asset of manifest.assets) {
    if (!byLicence.has(asset.licence)) byLicence.set(asset.licence, []);
    byLicence.get(asset.licence).push(asset);
  }
  const lines = [
    '# Dashboard image assets',
    '',
    'Generated by `node scripts/fetch-assets.js`. Do not edit by hand.',
    '',
    'The dashboard only ever renders `/img/...` paths, so the Content-Security-Policy',
    "stays `img-src 'self' data:` and no CDN is required at runtime.",
    '',
    '## Licences',
    ''
  ];
  for (const [licence, assets] of [...byLicence.entries()].sort()) {
    lines.push(`### ${licence}`, '', `${assets.length} file(s).`, '');
    for (const asset of assets.slice(0, 400)) lines.push(`- \`${asset.path}\` — ${asset.source}`);
    if (assets.length > 400) lines.push(`- … and ${assets.length - 400} more`);
    lines.push('');
  }
  lines.push(
    '## Not in git',
    '',
    'Minecraft item, block and entity textures are (c) Mojang and are not',
    'redistributable. `src/dashboard/public/img/{items,blocks,entity}` are',
    'gitignored: run this script to fetch them for a local dashboard. The',
    'dashboard falls back to its inline SVG icons when they are absent.',
    ''
  );
  fs.writeFileSync(path.join(IMG_DIR, 'ATTRIBUTION.md'), `${lines.join('\n')}\n`);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write([
      'Usage: node scripts/fetch-assets.js [--kind=icons,emoji,items,blocks,entity] [--force] [--list]',
      '',
      'Downloads the dashboard image assets into src/dashboard/public/img and writes',
      'manifest.json + ATTRIBUTION.md. Minecraft textures stay out of git.',
      ''
    ].join('\n'));
    return { ok: true, help: true };
  }
  const entries = ASSET_CATALOGUE.filter((entry) => options.kinds.includes(entry.kind));
  if (options.list) {
    for (const entry of entries) process.stdout.write(`${entry.path}\t${entry.url}\t${entry.licence}\n`);
    return { ok: true, listed: entries.length };
  }

  const manifest = readManifest();
  const byPath = new Map(manifest.assets.map((asset) => [asset.path, asset]));
  const results = { ok: true, written: 0, skipped: 0, failed: [], entries: entries.length };
  const log = (line) => { if (!options.quiet) process.stdout.write(`${line}\n`); };

  for (const entry of entries) {
    const target = path.join(IMG_DIR, entry.kind, entry.file);
    const existing = byPath.get(entry.path);
    if (!options.force && existing && fs.existsSync(target)) {
      results.skipped += 1;
      continue;
    }
    try {
      const fetched = await fetchEntry(entry);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, fetched.buffer);
      const record = {
        name: entry.name,
        kind: entry.kind,
        path: entry.path,
        source: fetched.source,
        canonical: entry.url,
        licence: entry.licence,
        sha256: sha256(fetched.buffer),
        bytes: fetched.buffer.length,
        gitignored: GITIGNORED_KINDS.has(entry.kind)
      };
      byPath.set(entry.path, record);
      results.written += 1;
      log(`wrote ${entry.path} (${fetched.buffer.length} bytes)`);
    } catch (err) {
      results.ok = false;
      results.failed.push({ path: entry.path, error: err.message });
      log(`failed ${entry.path}: ${err.message}`);
    }
  }

  // Keep entries for files that still exist, in catalogue order, then any
  // extras that were fetched from a different kind selection.
  const ordered = [];
  for (const entry of ASSET_CATALOGUE) {
    const record = byPath.get(entry.path);
    if (record && fs.existsSync(path.join(IMG_DIR, entry.kind, entry.file))) ordered.push(record);
  }
  const written = { version: 1, generatedAt: new Date().toISOString(), assets: ordered };
  fs.mkdirSync(IMG_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST, `${JSON.stringify(written, null, 2)}\n`);
  writeAttribution(written);
  log(`manifest: ${ordered.length} asset(s), ${results.written} written, ${results.skipped} skipped, ${results.failed.length} failed`);
  return results;
}

if (require.main === module) {
  // `| head` closes the pipe early; that is not an error worth a stack trace.
  process.stdout.on('error', (err) => { if (err && err.code === 'EPIPE') process.exit(0); });
  main().then((result) => {
    if (result && result.ok === false) process.exitCode = 1;
  }).catch((err) => {
    process.stderr.write(`fetch-assets failed: ${err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  main, parseArgs, ASSET_CATALOGUE, KINDS, GITIGNORED_KINDS, IMG_DIR, MANIFEST,
  ICON_NAMES, EMOJI, ITEMS, BLOCKS, LUCIDE_VERSION, TWEMOJI_VERSION, MC_VERSION
};
