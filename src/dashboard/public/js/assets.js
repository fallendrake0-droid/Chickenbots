/**
 * Downloaded image assets.
 *
 * `scripts/fetch-assets.js` writes `public/img/...` plus a manifest; the
 * dashboard fetches that manifest once and renders an <img> only for a file
 * the server can actually serve. Anything missing (a fresh clone before the
 * script runs, or the Mojang textures that are gitignored) keeps the inline
 * SVG from `icon()`, so the UI never shows a broken image.
 *
 * Only same-origin `/img/...` URLs are used: the CSP is `img-src 'self' data:`
 * and stays that way.
 */

const assetMap = new Map();
let loaded = false;
let pending = null;

function applyManifest(assets) {
  assetMap.clear();
  for (const asset of Array.isArray(assets) ? assets : []) {
    if (!asset || !asset.name || !asset.path) continue;
    if (!String(asset.path).startsWith('/img/')) continue;
    // First entry wins: the catalogue lists nav icons before emoji.
    if (!assetMap.has(asset.name)) assetMap.set(asset.name, String(asset.path));
  }
  loaded = true;
  return assetMap;
}

/** Path for a named asset, or null when it was not fetched. */
export function assetFor(name) {
  return assetMap.get(String(name)) || null;
}

export function assetsLoaded() { return loaded; }

/**
 * Load the manifest from the backend. Never throws: a missing manifest just
 * means "use the inline icons".
 */
export function loadAssets() {
  if (pending) return pending;
  pending = fetch('/api/assets', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((payload) => applyManifest(payload && payload.assets))
    .catch(() => { applyManifest([]); return assetMap; })
    .then((map) => { pending = null; return map; });
  return pending;
}

/** Test seam: install a manifest without a network round trip. */
export function setAssets(assets) { return applyManifest(assets); }
