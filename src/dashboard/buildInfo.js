'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(__dirname, 'public');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function hashFiles(files, root) {
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(path.relative(root, file).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Locate the git metadata without spawning a shell.
 *
 * `.git` is a directory in a plain checkout, but a *file* containing
 * `gitdir: ...` in a worktree, a submodule and a `git clone --separate-git-dir`
 * checkout. Only handling the directory case is why a worktree build reported
 * `nogit` while a plain checkout of the same commit reported a sha.
 */
function resolveGitDir(root = ROOT) {
  const dotGit = path.join(root, '.git');
  let stat = null;
  try { stat = fs.statSync(dotGit); } catch (_) { return null; }
  if (stat.isDirectory()) return { gitDir: dotGit, commonDir: readCommondir(dotGit) };
  if (!stat.isFile()) return null;
  let text = '';
  try { text = fs.readFileSync(dotGit, 'utf8'); } catch (_) { return null; }
  const match = text.match(/^gitdir:\s*(.+)$/m);
  if (!match) return null;
  const gitDir = path.resolve(root, match[1].trim());
  return { gitDir, commonDir: readCommondir(gitDir) };
}

/** A linked worktree keeps HEAD in its own gitdir and refs in the common dir. */
function readCommondir(gitDir) {
  try {
    const file = path.join(gitDir, 'commondir');
    if (fs.existsSync(file)) {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) return path.resolve(gitDir, value);
    }
  } catch (_) { /* no commondir: a normal repository */ }
  return gitDir;
}

function readRefSha(dir, ref) {
  for (const base of dir) {
    const loose = path.join(base, ref);
    try {
      if (fs.existsSync(loose)) {
        const sha = fs.readFileSync(loose, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
        if (/^ref:\s*(.+)$/.test(sha)) return null; // packed/loose indirection, handled by caller
      }
    } catch (_) { /* unreadable ref */ }
    const packed = path.join(base, 'packed-refs');
    try {
      if (fs.existsSync(packed)) {
        for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
          const entry = line.match(/^([0-9a-f]{40})\s+(.+)$/);
          if (entry && entry[2] === ref) return entry[1].toLowerCase();
        }
      }
    } catch (_) { /* unreadable packed-refs */ }
  }
  return null;
}

/**
 * The checked-out revision. `CHICKENBOTS_BUILD_SHA` wins so a packaged or
 * container build can identify itself; GIT_COMMIT/GITHUB_SHA are the CI
 * fallbacks. Returns null when nothing can be resolved - callers render that
 * as a single `nogit`, never `null`.
 */
function gitRevision(root = ROOT) {
  // Try every override in order: a malformed CHICKENBOTS_BUILD_SHA must not
  // hide a usable CI sha behind it.
  for (const key of ['CHICKENBOTS_BUILD_SHA', 'GIT_COMMIT', 'GITHUB_SHA']) {
    const value = String(process.env[key] || '').trim();
    if (/^[0-9a-f]{7,40}$/i.test(value)) return value.toLowerCase();
  }
  const git = resolveGitDir(root);
  if (!git) return null;
  let head = '';
  try { head = fs.readFileSync(path.join(git.gitDir, 'HEAD'), 'utf8').trim(); } catch (_) { return null; }
  if (/^[0-9a-f]{40}$/i.test(head)) return head.toLowerCase();
  const match = head.match(/^ref:\s*(.+)$/);
  if (!match) return null;
  const ref = match[1].trim();
  const dirs = git.commonDir === git.gitDir ? [git.gitDir] : [git.gitDir, git.commonDir];
  return readRefSha(dirs, ref);
}

function packageVersion(root = ROOT) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}

/**
 * One build identity covers the served frontend and the backend source. The
 * dashboard puts frontendHash on every JS/CSS URL and reports both hashes via
 * /api/build so a stale tab can prove it is stale instead of silently acting
 * on an old interface.
 */
function buildInfo({ publicDir = PUBLIC_DIR, root = ROOT } = {}) {
  const frontendFiles = walk(publicDir);
  const backendFiles = walk(path.join(root, 'src')).filter((file) => /\.(?:js|json)$/i.test(file));
  const manifest = path.join(root, 'package.json');
  if (fs.existsSync(manifest)) backendFiles.push(manifest);
  const frontendHash = hashFiles(frontendFiles, publicDir).slice(0, 12);
  const backendHash = hashFiles(backendFiles, root).slice(0, 12);
  const gitCommit = gitRevision(root);
  const appVersion = packageVersion(root);
  const shortGit = gitCommit ? gitCommit.slice(0, 7) : 'nogit';
  const buildId = `${appVersion}+${shortGit}.${frontendHash}.${backendHash}`;
  return {
    appVersion,
    gitCommit,
    gitShort: gitCommit ? gitCommit.slice(0, 7) : null,
    frontendHash,
    backendHash,
    buildId,
    builtAt: new Date().toISOString(),
    node: process.version,
    files: { frontend: frontendFiles.length, backend: backendFiles.length }
  };
}

/**
 * Uptime for /healthz and /api/build. `process.uptime()` excludes time the
 * host was suspended, while the runtime's own uptime includes it, so the two
 * endpoints disagreed after a suspended sandbox resumed. Both now measure the
 * same calendar interval: now minus the process/build start time.
 */
function buildUptimeMs(build, now = Date.now()) {
  const started = Date.parse(build && build.builtAt);
  return Number.isFinite(started) ? Math.max(0, now - started) : 0;
}

module.exports = { buildInfo, buildUptimeMs, hashFiles, walk, gitRevision, resolveGitDir, PUBLIC_DIR };
