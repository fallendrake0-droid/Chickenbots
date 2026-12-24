'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { config } = require('../config');
const { statusSnapshot } = require('../runtimeState');
const { toSpongeSchematic, toJSON } = require('../schematics/format');
const { exportSchematic } = require('../building/schematicIO');
const logStore = require('../logStore');
const { worldSnapshot, worldPulse } = require('./worldView');
const { buildInfo, buildUptimeMs } = require('./buildInfo');
const { buildManifest, availabilityFacts, commandEnvelope } = require('../commands/manifest');
const { createJobStore } = require('../commands/jobs');
const { isLoopbackHost, isAllowedHost } = require('../util/net');
const { sanitizeFilename } = require('../util/safePath');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const SESSION_RENEW_BEFORE_MS = 60 * 60 * 1000;
const SHELL_ROUTES = Object.freeze(new Set([
  'overview', 'world', 'activity', 'notifications', 'commands',
  'bots', 'navigation', 'players', 'team', 'profiles', 'connections',
  'survival', 'inventory', 'mining', 'excavation', 'woodcutting', 'farming',
  'fishing', 'auto-trading', 'exploration', 'sleep',
  'combat', 'combat-team', 'combat-gear', 'combat-supplies', 'combat-targets',
  'operations', 'builder-projects', 'site-survey', 'site-prep', 'lighting',
  'material-plan', 'warehouse', 'crew', 'qa', 'home', 'building', 'builder',
  'schematics', 'projects', 'history', 'tasks', 'logs', 'settings'
]));

/**
 * Download names come from route parameters or custom-catalogue ids. Strip
 * quotes, controls and separators so a crafted id cannot break the header
 * (Node rejects it, turning a download into a 500) or suggest a second file.
 */
function attachmentFilename(value, extension = '') {
  const base = String(value || '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 120);
  const ext = String(extension || '').replace(/[^A-Za-z0-9._-]/g, '');
  return `${base || 'schematic'}${ext}`;
}

/**
 * The dashboard can issue commands, so a non-loopback bind without a token is
 * only allowed when the operator explicitly accepts the risk. Returning a
 * message instead of hiding the decision keeps startup errors actionable.
 */
function dashboardBindProblem({ host, token, allowInsecure } = {}) {
  if (token) return null;
  if (isLoopbackHost(host)) return null;
  if (allowInsecure === true) return null;
  return `refusing to expose the unauthenticated control plane on ${host}; bind 127.0.0.1, set DASHBOARD_TOKEN, or set DASHBOARD_ALLOW_INSECURE=true for a trusted local preview`;
}

/**
 * Dashboard server. Binds loopback by default because it can issue commands;
 * a non-loopback bind needs a token or an explicit allow-insecure opt-in. All
 * client URLs are relative. Commands go through the same validated registry as
 * the terminal (chat is never an execution source).
 */
function createDashboard(services, { port = config.dashboard.port, host = config.dashboard.host } = {}) {
  const app = express();
  const build = buildInfo();
  // Absolute asset roots keep a nested deep link such as /bots/name from
  // resolving css/... against /bots/. Hash routes still use the fragment.
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const versioned = (url) => `/${url.replace(/^\.?\//, '')}?v=${build.frontendHash}`;
  app.disable('x-powered-by');
  // Behind the documented preview proxy the socket peer is always the proxy, so
  // every browser shared one rate-limit bucket. Only trust it when configured.
  app.set('trust proxy', config.dashboard.trustProxy ? 'loopback' : false);

  // Optional control-plane password. Basic auth is used because browsers show
  // a native prompt and EventSource/fetch reuse the cached credentials. An
  // empty token is allowed for the loopback demo, but startup warns loudly
  // when the dashboard is bound beyond loopback.
  const accessToken = String(config.dashboard.token || '');
  const secureEqual = (a, b) => {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  };
  // Sessions are HMAC-signed and per-process. The old cookie was
  // sha256('chickenbots:'+token): identical across restarts, never revocable,
  // and accepted anywhere the token was, which made it a permanent password.
  const sessionKey = accessToken ? crypto.randomBytes(32) : null;
  const signSession = (id, exp) => crypto.createHmac('sha256', sessionKey).update(`${id}.${exp}`).digest('base64url');
  const issueSession = () => {
    const id = crypto.randomBytes(16).toString('hex');
    const exp = Date.now() + SESSION_TTL_MS;
    return { value: `${id}.${exp}.${signSession(id, exp)}`, exp };
  };
  const verifySession = (value) => {
    if (!sessionKey) return null;
    const parts = String(value || '').split('.');
    if (parts.length !== 3) return null;
    const [id, expRaw, signature] = parts;
    const exp = Number(expRaw);
    if (!/^[0-9a-f]{32}$/.test(id) || !Number.isFinite(exp) || exp <= Date.now()) return null;
    if (!secureEqual(signature, signSession(id, exp))) return null;
    return { id, exp };
  };
  const headerToken = (req) => {
    const header = String(req.headers.authorization || '');
    const basic = header.match(/^Basic\s+(.+)$/i);
    if (basic) {
      try {
        const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
        // Username is ignored; the password is the configured token.
        return decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : decoded;
      } catch (_) { return ''; }
    }
    const bearer = header.match(/^Bearer\s+(.+)$/i);
    return bearer ? bearer[1] : '';
  };
  const cookieValue = (req) => {
    const match = String(req.headers.cookie || '').match(/(?:^|;\s*)cb_dash=([^;]+)/);
    return match ? match[1] : '';
  };
  const cookieIsSecure = (req) => Boolean(req.secure)
    || (config.dashboard.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');

  // BUG-01: the Host header decides whether this request is for us at all. A
  // name that resolves to 127.0.0.1 (DNS rebinding) would otherwise pass the
  // same-origin check by matching its own Host.
  let listeningPort = null;
  const allowedHosts = Array.isArray(config.dashboard.allowedHosts) ? config.dashboard.allowedHosts : [];
  const forwardedHost = (req) => (config.dashboard.trustProxy
    ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
    : '');

  app.use((req, res, next) => {
    res.setHeader('X-Chickenbots-Build', build.buildId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'"
    ].join('; '));
    next();
  });
  app.use((req, res, next) => {
    // /healthz is a liveness probe for bind checks; it reveals nothing and must
    // answer even when the preview proxy forwards its own host name.
    if (req.path === '/healthz') return next();
    const candidate = forwardedHost(req) || String(req.headers.host || '');
    if (isAllowedHost(candidate, { allowed: allowedHosts, port: listeningPort })) return next();
    res.setHeader('Cache-Control', 'no-store');
    return res.status(421).json({
      ok: false, code: 'HOST_REFUSED', host: candidate || null,
      error: `Host '${candidate || '(missing)'}' is not allowed; set DASHBOARD_ALLOWED_HOSTS to accept it`
    });
  });
  app.use((req, res, next) => {
    if (req.path === '/healthz' || !accessToken) return next();
    if (secureEqual(headerToken(req), accessToken)) {
      // Remember the authenticated browser so EventSource and static assets do
      // not depend on re-sending Basic credentials. The cookie is only set when
      // missing or near expiry, so Max-Age cannot slide forever.
      const existing = verifySession(cookieValue(req));
      if (!existing || existing.exp - Date.now() < SESSION_RENEW_BEFORE_MS) {
        const session = issueSession();
        res.setHeader('Set-Cookie', `cb_dash=${session.value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${cookieIsSecure(req) ? '; Secure' : ''}`);
      }
      return next();
    }
    if (verifySession(cookieValue(req))) return next();
    res.setHeader('WWW-Authenticate', 'Basic realm="Chickenbots control plane", charset="UTF-8"');
    return res.status(401).json({ ok: false, error: 'dashboard authentication required' });
  });
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // The schematic upload accepts raw bytes for every content type, including
  // application/json (native schematics). Letting the JSON parser claim it meant
  // req.body was an object and the upload was rejected as "empty".
  app.use(express.json({
    limit: '2mb',
    type: (req) => req.path !== '/api/schematics/upload' && Boolean(req.is('application/json'))
  }));
  // Live telemetry must never be served from a browser or proxy cache: a
  // cached /api/settings response is enough to show a retired roster.
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  const publicDir = path.join(__dirname, 'public');
  const indexFile = path.join(publicDir, 'index.html');

  // The application shell is never cached. Every asset URL carries the content
  // hash of the whole frontend, so a source change produces new module URLs
  // instead of leaving old ES modules in the browser's module cache.
  const renderIndex = (req, res) => {
    try {
      let html = fs.readFileSync(indexFile, 'utf8');
      html = html.replace(/\b(href|src)="((?:\.\/)?(?:css|js)\/[^"?#]+)(?:\?[^"]*)?"/g, (match, attribute, url) => `${attribute}="${versioned(url)}"`);
      html = html.replace('<head>', `<head>\n  <meta name="chickenbots-build" content="${build.buildId}" />\n  <meta name="chickenbots-frontend" content="${build.frontendHash}" />\n  <meta name="chickenbots-backend" content="${build.backendHash}" />`);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.type('html').send(html);
    } catch (err) {
      res.status(500).type('text').send(`dashboard shell unavailable: ${err.message}`);
    }
  };
  app.get(['/', '/index.html'], renderIndex);

  const assetFile = (urlPath) => {
    let decoded;
    try { decoded = decodeURIComponent(urlPath); } catch (_) { return null; }
    const file = path.resolve(publicDir, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
    return file.startsWith(`${publicDir}${path.sep}`) ? file : null;
  };
  const sendVersionedAsset = (req, res, next, { rewriteModules = false } = {}) => {
    const file = assetFile(req.path);
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return next();
    try {
      let body = fs.readFileSync(file);
      if (rewriteModules) {
        // ES modules cache by URL. Rewriting every relative import to the same
        // content hash makes nested modules cache-safe as well.
        body = body.toString('utf8').replace(/(['"])(\.{1,2}\/[^'"]+\.js)\1/g, (match, quote, target) => `${quote}${target}?v=${build.frontendHash}${quote}`);
      }
      const current = req.query.v === build.frontendHash;
      res.setHeader('Cache-Control', current ? 'public, max-age=31536000, immutable' : 'no-cache');
      res.type(rewriteModules ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8');
      res.send(body);
    } catch (err) {
      next(err);
    }
  };
  app.get(/^\/js\/.*\.js$/, (req, res, next) => sendVersionedAsset(req, res, next, { rewriteModules: true }));
  app.get(/^\/css\/.*\.css$/, (req, res, next) => sendVersionedAsset(req, res, next));
  app.use(express.static(publicDir, {
    index: false,
    setHeaders(res, file) {
      // Unversioned fallbacks and the HTML shell must revalidate. Versioned
      // JS/CSS is served above with an immutable one-year policy.
      if (/\.(?:html|js|css)$/i.test(file)) res.setHeader('Cache-Control', 'no-cache');
    }
  }));
  // Hash-routed views use `#/route`, so the browser never requests those
  // paths during navigation. A refresh on a typed-in deep link such as
  // `/players` should still boot the shell, but a genuinely unknown path must
  // stay a 404. Keep this list aligned with NAV_GROUPS in public/js/router.js.
  // Serve the shell for typed deep links and tab refreshes. This is a pathless
  // middleware rather than a string wildcard route: Express 5 routes through
  // path-to-regexp 8, which rejects a bare '*' with "Missing parameter name at
  // index 1" while the route is being registered. A pathless app.use is parsed
  // by neither version and is safe under both Express 4 and 5. It is registered
  // after every API route below, so an API path can never fall through to HTML.
  const serveShell = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path === '/api' || req.path.startsWith('/api/') || req.path === '/healthz') return next();
    // A missing .js/.css/image/download must remain a 404, never the shell.
    if (req.path.includes('.')) return next();
    const segment = req.path.split('/').filter(Boolean)[0] || '';
    if (!SHELL_ROUTES.has(segment)) return next();
    return renderIndex(req, res);
  };
  // Snapshot assembly takes a few tens of milliseconds. Keep only a very
  // short coalescing cache for concurrent callers, and always force a fresh
  // build for the state endpoint and the SSE stream: a stale "online" card is
  // worse than spending the milliseconds.
  const SNAPSHOT_CACHE_MS = 500;
  let snapshotCache = { at: 0, value: null };
  const invalidate = () => { snapshotCache = { at: 0, value: null }; };
  // One manifest per short window. It is the only document the operator
  // surfaces are built from; availability inside it is live runtime fact, so
  // the cache is deliberately tiny rather than a stale "everything available".
  const commandJobs = createJobStore();
  let manifestCache = { at: 0, value: null };
  const currentManifest = (force = false) => {
    if (!force && manifestCache.value && Date.now() - manifestCache.at < 500) return manifestCache.value;
    const commands = services.commands && typeof services.commands.list === 'function' ? services.commands.list() : [];
    const value = buildManifest({ commands, build, facts: availabilityFacts(services) });
    manifestCache = { at: Date.now(), value };
    return value;
  };
  const snapshot = (force = false) => {
    if (!force && snapshotCache.value && Date.now() - snapshotCache.at < SNAPSHOT_CACHE_MS) return snapshotCache.value;
    const started = Date.now();
    const value = statusSnapshot(services);
    const elapsed = Date.now() - started;
    if (elapsed >= 1000) {
      // Name the section that spent the time. The old message only said the
      // snapshot was slow, which sent this investigation into _syncBots even
      // though the block happened here.
      const sections = value && value.performance && value.performance.sections ? value.performance.sections : {};
      const breakdown = Object.entries(sections)
        .filter(([, ms]) => Number(ms) >= 50)
        .sort((a, b) => b[1] - a[1])
        .map(([name, ms]) => `${name}=${ms}ms`)
        .join(', ');
      services.logger?.warn(`dashboard state snapshot took ${elapsed}ms; it blocked the event loop${breakdown ? ` (${breakdown})` : ''}`);
    }
    // Make the event-loop watchdog blame this timer, not the last tick phase.
    services.runtime?.recordExternalWork?.('dashboard-snapshot', elapsed);
    snapshotCache = { at: Date.now(), value };
    return snapshotCache.value;
  };
  // Map, not Set: the world revision that each browser has already been sent is
  // per client. A single global cursor meant a new client's connect consumed the
  // revision for everyone else, so their terrain view silently stopped updating.
  const eventClients = new Map();
  let eventTimer = null;
  // Any API hit (dashboard page, CLI through the HTTP control plane, tests)
  // means somebody reads the status cache; the runtime uses this to avoid
  // spending live CPU on scans nobody will look at.
  let lastApiActivityAt = 0;
  app.use((req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) lastApiActivityAt = Date.now();
    next();
  });
  const startEventTimer = () => {
    if (eventTimer) return;
    // Two seconds keeps the browser close to the real connection state without
    // rebuilding the full bot/action/library snapshot every second; a large
    // snapshot can otherwise consume a noticeable share of the event loop.
    eventTimer = setInterval(() => {
      if (!eventClients.size) return;
      let payload;
      let worldPayload = null;
      let worldRevision = null;
      try {
        payload = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
        const pulse = worldPulse(services);
        worldRevision = pulse.revision;
        worldPayload = `event: world\ndata: ${JSON.stringify(pulse)}\n\n`;
      } catch (err) {
        // A status-assembly bug must not take down the process or leave the
        // browser showing the previous (possibly all-online) frame.
        services.logger?.error(`dashboard snapshot failed: ${err.message}`);
        payload = `event: error\ndata: ${JSON.stringify({ at: new Date().toISOString(), error: 'state snapshot failed' })}\n\n`;
      }
      for (const [client, state] of [...eventClients]) {
        try {
          // Drop a client that cannot keep up instead of growing the socket
          // buffer without bound.
          if (client.writableLength > 1024 * 1024) {
            eventClients.delete(client);
            client.end();
            continue;
          }
          client.write(payload);
          if (worldPayload && state.revision !== worldRevision) {
            state.revision = worldRevision;
            client.write(worldPayload);
          }
        } catch (_) { eventClients.delete(client); }
      }
    }, 2000);
    if (eventTimer.unref) eventTimer.unref();
  };

  // Mutating routes accept same-origin requests only and are rate limited.
  const buckets = new Map();
  const rateLimit = (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'local';
    // Prune expired buckets so a long-lived dashboard cannot be memory-DoSed
    // by many source addresses. The map also has a hard cap.
    if (buckets.size > 2048) {
      for (const [key, entry] of buckets) if (entry.resetAt <= now) buckets.delete(key);
      if (buckets.size > 8192) buckets.clear();
    }
    const bucket = buckets.get(ip) || { count: 0, resetAt: now + 60000 };
    if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60000; }
    bucket.count++;
    buckets.set(ip, bucket);
    if (bucket.count > 120) return res.status(429).json({ ok: false, error: 'rate limit exceeded; try again shortly' });
    return next();
  };
  // The world scanner is the most expensive read path. Give it its own
  // bounded bucket so a polling client cannot consume the command quota, and
  // so a hostile loop cannot pin the scanner without an explicit 429.
  const worldBuckets = new Map();
  const worldRateLimit = (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'local';
    if (worldBuckets.size > 1024) {
      for (const [key, entry] of worldBuckets) if (entry.resetAt <= now) worldBuckets.delete(key);
      if (worldBuckets.size > 4096) worldBuckets.clear();
    }
    const bucket = worldBuckets.get(ip) || { count: 0, resetAt: now + 60000 };
    if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60000; }
    bucket.count++;
    worldBuckets.set(ip, bucket);
    if (bucket.count > 120) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ ok: false, code: 'WORLD_RATE_LIMITED', error: 'world view rate limit exceeded; try again shortly' });
    }
    return next();
  };
  const sameOrigin = (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      // Compare against the allow-list, not against the request's own Host: a
      // rebinding page sends an Origin that matches its forged Host.
      let host = '';
      try { host = new URL(origin).host; } catch (_) {
        return res.status(403).json({ ok: false, code: 'ORIGIN_REFUSED', error: 'invalid origin' });
      }
      if (!isAllowedHost(host, { allowed: allowedHosts, port: listeningPort })) {
        return res.status(403).json({ ok: false, code: 'ORIGIN_REFUSED', error: 'cross-origin request refused' });
      }
    }
    return next();
  };
  // Defence in depth against simple-request CSRF: a mutating call with a body
  // must be JSON. The schematic upload is exempt because it accepts raw bytes
  // (its native JSON uploads are handled by the raw parser below).
  const requireJsonBody = (req, res, next) => {
    if (req.path === '/api/schematics/upload') return next();
    const length = Number(req.headers['content-length'] || 0);
    const hasBody = (Number.isFinite(length) && length > 0) || req.headers['transfer-encoding'] !== undefined;
    if (!hasBody || req.is('application/json')) return next();
    return res.status(415).json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', error: 'send the request body as application/json' });
  };

  // Apply the body-type rule to every mutating route centrally, so a new POST
  // cannot be added without it.
  app.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    return requireJsonBody(req, res, next);
  });

  app.get('/healthz', (req, res) => {
    res.json({ ok: true, uptimeMs: buildUptimeMs(build), mode: services.mode || 'live', build });
  });

  /**
   * Images the dashboard may render as <img>.
   *
   * `scripts/fetch-assets.js` writes public/img/manifest.json; entries are
   * filtered to files that exist right now, so a gitignored Mojang texture
   * (never fetched) is not advertised and the UI keeps its inline SVG.
   */
  app.get('/api/assets', (req, res) => {
    try {
      const manifestPath = path.join(__dirname, 'public', 'img', 'manifest.json');
      let assets = [];
      if (fs.existsSync(manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assets = (Array.isArray(parsed.assets) ? parsed.assets : []).filter((asset) => {
          if (!asset || typeof asset.path !== 'string' || !asset.path.startsWith('/img/')) return false;
          try {
            return fs.existsSync(path.join(__dirname, 'public', asset.path.slice('/'.length)));
          } catch (_) {
            return false;
          }
        }).map((asset) => ({
          name: asset.name, path: asset.path, kind: asset.kind || null,
          licence: asset.licence || null, sha256: asset.sha256 || null
        }));
      }
      res.json({ ok: true, assets });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/build', (req, res) => {
    res.json({ ok: true, build: { ...build, uptimeMs: buildUptimeMs(build), mode: services.mode || 'live' } });
  });

  app.get('/api/state', (req, res) => {
    try {
      res.json({ ok: true, state: snapshot() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/diagnostics/export', (req, res) => {
    try {
      const payload = {
        exportedAt: new Date().toISOString(),
        note: 'Credentials are redacted by the logger and the dashboard state builder.',
        state: snapshot(),
        logs: logStore.recent({ limit: 500 })
      };
      res.setHeader('Content-Disposition', 'attachment; filename="chickenbots-diagnostics.json"');
      res.type('application/json').send(JSON.stringify(payload, null, 2));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/logs', (req, res) => {
    const { limit = 120, level = null, scope = null, q = null, since = 0 } = req.query;
    const logs = logStore.recent({ limit, level, scope, q, since });
    res.json({ ok: true, logs, stats: logStore.stats() });
  });

  app.get('/api/settings', (req, res) => {
    // state() walks every bot and controller; read it once per request.
    const runtimeState = services.runtime ? services.runtime.state() : null;
    res.json({
      ok: true,
      settings: {
        server: { host: config.server.host, port: config.server.port, version: config.server.version, auth: config.server.auth, joinIntervalMs: config.server.joinIntervalMs, joinJitterMs: config.server.joinJitterMs, rejoinDelayMs: config.server.rejoinDelayMs },
        // The join skin command is retired: the server applies the skin itself.
        // The setting is still parsed so an old .env has something to warn
        // about, but it is reported as retired and its command/delay are not
        // exposed (or shown in the UI).
        joinSkin: { retired: true, enabled: false, command: null, delayMs: null },
        authentication: {
          profile: config.server.authProfile,
          mode: config.server.authMode,
          connectionAuth: config.server.auth,
          registrationEnabled: config.server.authRegistrationEnabled === true,
          maxAttempts: config.server.authMaxAttempts,
          credentialsConfigured: Object.keys(config.server.credentials || {}).length,
          credentialFileError: config.server.credentialsError || null
        },
        dashboard: { host: config.dashboard.host, port: config.dashboard.port, allowInsecure: config.dashboard.allowInsecure === true },
        security: {
          tokenRequired: Boolean(accessToken),
          passwordConfigured: Boolean(config.server.loginPassword || config.server.registerPassword || Object.keys(config.server.credentials || {}).length),
          allowInsecure: config.dashboard.allowInsecure === true,
          allowedHosts: [...allowedHosts],
          trustProxy: config.dashboard.trustProxy === true,
          maxSse: config.dashboard.maxSse,
          hostGuard: true
        },
        roster: services.runtime && Array.isArray(services.runtime.roster) ? [...services.runtime.roster] : config.team.names,
        pve: config.autonomy.pve,
        pvp: config.autonomy.pvp,
        ai: { enabled: config.autonomy.ai.enabled, provider: config.autonomy.ai.provider || null },
        autonomy: { tickMs: config.autonomy.tickMs, enabled: runtimeState ? runtimeState.running : false, paused: runtimeState ? runtimeState.paused : false },
        excavation: { maxBlocks: config.excavation ? config.excavation.maxBlocks : null },
        reserves: config.reserves,
        limits: { commandRatePerMinute: 120, requestBodyMb: 2 }
      }
    });
  });

  app.get('/api/queue', (req, res) => {
    if (!services.runtime) return res.status(503).json({ ok: false, error: 'runtime unavailable' });
    const state = services.runtime.state();
    res.json({ ok: true, joinQueue: state.joinQueue, bots: state.bots.map((bot) => ({ name: bot.name, ready: bot.ready, lastSpawn: bot.lastSpawn || null })), connectionErrors: state.connectionErrors });
  });

  app.post('/api/queue/:action', sameOrigin, rateLimit, async (req, res) => {
    if (!services.runtime) return res.status(503).json({ ok: false, error: 'runtime unavailable' });
    const action = req.params.action;
    try {
      if (action === 'reset-cooldown') {
        // The join scheduler owns the authoritative cooldown. Clear it through
        // the runtime method; resetting only the mirrors let the next failure
        // copy the old pause and strike level back into the queue.
        const reset = typeof services.runtime.resetJoinCooldown === 'function'
          ? services.runtime.resetJoinCooldown()
          : null;
        const cleared = reset ? reset.cleared : { cooldownUntil: services.runtime.joinCooldownUntil || null, strikes: services.runtime.throttleStrikes || 0 };
        if (!reset) {
          services.runtime.joinCooldownUntil = 0;
          services.runtime.throttleStrikes = 0;
          services.runtime.nextJoinAt = 0;
        }
        if (services.logger) services.logger.warn(`join queue cooldown cleared from dashboard (was ${cleared.cooldownUntil ? new Date(cleared.cooldownUntil).toISOString() : 'none'}, ${cleared.strikes} strike(s))`);
        invalidate();
        return res.json({ ok: true, cleared, scheduler: reset ? reset.scheduler : null, joinQueue: services.runtime.state().joinQueue });
      }
      if (action === 'retry-all') {
        const results = [];
        for (const bot of services.runtime.bots.values()) {
          if (bot.ready) continue;
          results.push({ name: bot.name, ...(await services.runtime.reconnectBot(bot.name)) });
        }
        invalidate();
        return res.json({ ok: true, queued: results.length, results });
      }
      return res.status(400).json({ ok: false, error: 'unknown queue action' });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/bot/:name/:action', sameOrigin, rateLimit, async (req, res) => {
    if (!services.runtime) return res.status(503).json({ ok: false, error: 'runtime unavailable' });
    const { name, action } = req.params;
    const roster = Array.isArray(services.runtime.roster) ? services.runtime.roster : config.team.names;
    if (!roster.includes(name)) return res.status(404).json({ ok: false, error: 'unknown bot' });
    if (!['reconnect', 'disconnect', 'state'].includes(action)) return res.status(400).json({ ok: false, error: 'unknown action' });
    try {
      let result;
      if (action === 'reconnect') result = await services.runtime.reconnectBot(name);
      else if (action === 'disconnect') result = await services.runtime.disconnectBot(name, 'dashboard');
      else result = { ok: true, bot: services.runtime.botState(name) };
      // Connection actions change the truth immediately; do not let the next
      // state request reuse a snapshot taken before the action.
      invalidate();
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/world', worldRateLimit, async (req, res) => {
    // A world snapshot is dynamic observation data. It must never be cached as
    // a static asset by a browser, CDN or preview proxy.
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    try {
      const result = await worldSnapshot(services, {
        bot: req.query.bot,
        x: req.query.x,
        y: req.query.y,
        z: req.query.z,
        radius: req.query.radius,
        height: req.query.height,
        mode: req.query.mode,
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      if (result && result.ok === false && result.code === 'WORLD_BUSY') {
        res.setHeader('Retry-After', '1');
        return res.status(503).json(result);
      }
      return res.json(result);
    } catch (err) {
      if (err.code === 'ABORTED' || controller.signal.aborted) return;
      services.logger?.warn(`world view failed: ${err.message}`);
      return res.status(500).json({ ok: false, code: 'WORLD_VIEW_FAILED', error: err.message });
    }
  });

  app.get('/api/commands', (req, res) => {
    if (!services.commands) return res.status(503).json({ ok: false, error: 'commands unavailable' });
    const commands = services.commands.list();
    const targets = services.commands.targets ? services.commands.targets() : null;
    const manifest = currentManifest();
    res.json({
      ok: true,
      commands,
      targets,
      catalogue: { commands, targets, taskTypes: services.commands.taskTypes || [] },
      history: services.commands.recent(30),
      taskTypes: services.commands.taskTypes || [],
      manifest: {
        schemaVersion: manifest.schemaVersion,
        revision: manifest.revision,
        version: manifest.version,
        buildId: manifest.build ? manifest.build.buildId : null,
        totals: manifest.totals
      }
    });
  });

  /**
   * The command manifest: schema, registry revision, build identity, categories,
   * argument/option schemas, UI metadata, availability and capabilities. Every
   * generated control reads this document; nothing is hard-coded per command.
   */
  app.get('/api/commands/manifest', (req, res) => {
    if (!services.commands) return res.status(503).json({ ok: false, error: 'commands unavailable' });
    const manifest = currentManifest();
    // The ETag covers the contract revision *and* the availability verdict, so
    // a bot going offline refreshes the document once while an idle poll costs
    // a 304. Rendering stays in one place; the client never guesses readiness.
    const availabilityKey = manifest.commands.map((command) => command.availability.code).join(',');
    const availabilityHash = crypto.createHash('sha256').update(availabilityKey).digest('hex').slice(0, 10);
    const etag = `W/"${manifest.schemaVersion}-${manifest.revision.slice(0, 20)}-${availabilityHash}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    if (String(req.headers['if-none-match'] || '') === etag) return res.status(304).end();
    res.json({ ok: true, manifest });
  });

  /**
   * Server-side preview. The line returned here is produced by the registry's
   * canonical serialiser, so the preview an operator sees is byte-identical to
   * what the terminal and the structured executor send.
   */
  app.post('/api/commands/preview', sameOrigin, rateLimit, (req, res) => {
    if (!services.commands) return res.status(503).json({ ok: false, error: 'commands unavailable' });
    const body = req.body || {};
    const name = String(body.name || '').trim().toLowerCase();
    const args = body.args === undefined ? [] : body.args;
    if (!name) return res.status(400).json({ ok: false, code: 'ARGS', error: 'missing command name' });
    if (!Array.isArray(args)) return res.status(400).json({ ok: false, code: 'ARGS', error: 'command args must be an array' });
    const check = services.commands.validate(name, args);
    if (!check.ok) return res.status(400).json({ ok: false, ...check, name, args });
    let line;
    try {
      line = services.commands.serialize(name, args);
    } catch (err) {
      return res.status(400).json({ ok: false, code: err.code || 'ARGS', error: err.message, name, args });
    }
    const manifest = currentManifest();
    const entry = manifest.commands.find((command) => command.name === check.command) || null;
    res.json({
      ok: true,
      name: check.command,
      args,
      line,
      requiresConfirmation: check.requiresConfirmation === true,
      dangerous: entry ? entry.dangerous === true : false,
      confirmation: entry ? entry.confirmation : 'never',
      confirmationMessage: entry ? entry.confirmationMessage : null,
      availability: entry ? entry.availability : null,
      manifestVersion: manifest.revision
    });
  });

  /** Job status for commands submitted with `async: true`. */
  app.get('/api/commands/jobs', (req, res) => {
    const ids = typeof req.query.ids === 'string' ? req.query.ids.split(',').map((id) => id.trim()).filter(Boolean) : null;
    res.json({ ok: true, jobs: commandJobs.list(ids) });
  });

  app.get('/api/commands/jobs/:id', (req, res) => {
    const job = commandJobs.get(req.params.id);
    if (!job) return res.status(404).json({ ok: false, code: 'UNKNOWN_JOB', error: 'unknown job' });
    res.json({ ok: true, job });
  });

  /**
   * Cancellation is explicit about what it can do. The job record is marked
   * cancelled, but a handler only stops if the command has a stop action that
   * the caller also sends; the response never claims the work has stopped.
   */
  app.post('/api/commands/jobs/:id/cancel', sameOrigin, rateLimit, (req, res) => {
    const job = commandJobs.cancel(req.params.id);
    if (!job) return res.status(404).json({ ok: false, code: 'UNKNOWN_JOB', error: 'unknown job' });
    res.json({
      ok: true,
      job,
      handlerStopped: false,
      note: 'Cancellation detaches this client. Send the command stop action to stop backend work.'
    });
  });

  app.get('/api/commands/targets', (req, res) => {
    if (!services.commands || !services.commands.targets) return res.status(503).json({ ok: false, error: 'target catalogue unavailable' });
    res.json({ ok: true, ...services.commands.targets() });
  });

  /**
   * Single command entry point for every dashboard control. A structured
   * {name, args, confirm} body is validated and serialised by the registry, so
   * the browser never hand-assembles a command line. A raw `line` is retained
   * for the terminal and for backwards compatibility with existing clients.
   */
  app.post('/api/command', sameOrigin, rateLimit, async (req, res) => {
    if (!services.commands) return res.status(503).json({ ok: false, error: 'commands unavailable' });
    const body = req.body || {};
    const { line, confirm } = body;
    // HTTP is the dashboard source, full stop: a browser must not be able to
    // write 'terminal' or 'cli' into the audit trail. The operator is a display
    // label, so it is cleaned and namespaced rather than trusted.
    const source = 'dashboard';
    const label = String(body.operator || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
    const operator = label ? `dashboard:${label}` : 'dashboard';
    // A browser that loaded an older manifest is refused instead of running
    // today's grammar with yesterday's arguments. The response carries the new
    // version so the client can rebuild its controls immediately.
    const requestedVersion = body.manifestVersion === undefined || body.manifestVersion === null
      ? null : String(body.manifestVersion);
    const manifest = currentManifest();
    if (requestedVersion && requestedVersion !== manifest.revision && requestedVersion !== manifest.version) {
      return res.status(409).json({
        ok: false,
        code: 'OUTDATED_INTERFACE',
        error: 'This control was built from an older command registry. Refresh to continue.',
        manifestVersion: manifest.revision,
        manifest: { schemaVersion: manifest.schemaVersion, revision: manifest.revision, version: manifest.version },
        build: manifest.build
      });
    }
    if (body.name !== undefined) {
      const name = String(body.name || '').trim().toLowerCase();
      const args = body.args === undefined ? [] : body.args;
      if (!name) return res.status(400).json({ ok: false, code: 'ARGS', error: 'missing command name' });
      if (!Array.isArray(args)) return res.status(400).json({ ok: false, code: 'ARGS', error: 'command args must be an array' });
      const check = services.commands.validate(name, args);
      if (!check.ok) return res.status(400).json({ ...check, name, args });
      const entry = manifest.commands.find((command) => command.name === check.command) || null;
      const scope = entry ? entry.scope : null;
      const requestId = typeof body.requestId === 'string' && /^[a-z0-9-]{1,64}$/i.test(body.requestId)
        ? body.requestId : `req-${crypto.randomBytes(6).toString('hex')}`;
      if (body.async === true) {
        const started = Date.now();
        const job = commandJobs.start({
          name: check.command,
          args,
          scope,
          requestId,
          run: () => services.commands.executeStructured({ name, args, source, operator, confirmed: confirm === true })
        });
        invalidate();
        return res.status(202).json({
          ok: true,
          accepted: true,
          queued: true,
          requestId,
          name: check.command,
          scope,
          job,
          state: job.state,
          statusUrl: `/api/commands/jobs/${job.id}`,
          manifestVersion: manifest.revision,
          queuedMs: Date.now() - started
        });
      }
      try {
        const result = await services.commands.executeStructured({ name, args, source, operator, confirmed: confirm === true });
        invalidate();
        // Contract rejections (unknown command, unserialisable argument) are a
        // client error even when the registry recorded them instead of throwing.
        const rejection = result && result.ok === false ? result.result : null;
        if (rejection && ['ARGS', 'UNKNOWN_COMMAND'].includes(rejection.code)) {
          return res.status(400).json({ ...result, ok: false, code: rejection.code, error: rejection.error });
        }
        return res.json({
          ...result,
          requestId,
          registryId: (result && result.id) || null,
          envelope: commandEnvelope(result, { requestId, name: check.command, scope })
        });
      } catch (err) {
        return res.status(400).json({ ok: false, code: err.code || 'ARGS', error: err.message, name, args });
      }
    }
    if (!line) return res.status(400).json({ ok: false, code: 'ARGS', error: 'missing command line' });
    // A number/object here is a client bug. Coercing it ran a command line the
    // caller never wrote (the registry stringified it downstream).
    if (typeof line !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARGS', error: 'command line must be a string' });
    }
    try {
      const result = await services.commands.execute(line, { source, operator, confirmed: confirm === true });
      invalidate();
      res.json({ ...result, envelope: commandEnvelope(result, { name: result && result.command }) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/schematics', (req, res) => {
    if (!services.library || !services.library.loaded) return res.status(503).json({ ok: false, error: 'library not generated' });
    const { tier = null, category = null, q = null, difficulty = null, maxWidth = null, maxLength = null, maxHeight = null, material = null, limit = 24, offset = 0 } = req.query;
    const size = Math.min(200, Math.max(1, Number(limit) || 24));
    const start = Math.max(0, Number(offset) || 0);
    const { custom = null, sort = null, tag = null, format = null } = req.query;
    let filtered = services.library.list({ tier, category, q, tag, format, limit: Number.MAX_SAFE_INTEGER, excludeCustom: custom === 'false', sort });
    if (custom === 'true') filtered = filtered.filter((d) => d.custom);
    if (difficulty) filtered = filtered.filter((d) => Number(d.difficulty) === Number(difficulty));
    if (maxWidth) filtered = filtered.filter((d) => d.dimensions.width <= Number(maxWidth));
    if (maxLength) filtered = filtered.filter((d) => d.dimensions.length <= Number(maxLength));
    if (maxHeight) filtered = filtered.filter((d) => d.dimensions.height <= Number(maxHeight));
    if (material) {
      filtered = filtered.filter((d) => {
        const entry = services.library.get(d.id);
        return entry && Object.keys(entry.materials || {}).some((name) => name.includes(material));
      });
    }
    const designs = filtered.slice(start, start + size);
    res.json({ ok: true, count: services.library.knownCount, total: filtered.length, offset: start, limit: size, designs });
  });

  // Registered before the generic design route below. Both patterns match one
  // path segment, so ':id' answered first and every raw export request came
  // back as "unknown schematic" even for a design that exists.
  app.get('/api/schematics/:id.json', (req, res) => {
    if (!services.library || !services.library.loaded) return res.status(503).json({ ok: false, error: 'library not generated' });
    const design = services.library.get(req.params.id);
    if (!design) return res.status(404).json({ ok: false, error: 'unknown schematic' });
    res.json({ ok: true, schematic: toJSON(services.library.build(design.id)) });
  });

  app.get('/api/schematics/:id', (req, res) => {
    if (!services.library || !services.library.loaded) return res.status(503).json({ ok: false, error: 'library not generated' });
    const design = services.library.get(req.params.id);
    if (!design) return res.status(404).json({ ok: false, error: 'unknown schematic' });
    const schematic = services.library.build(design.id);
    res.json({
      ok: true,
      design,
      materials: Object.entries(design.materials).sort((a, b) => b[1] - a[1]).slice(0, 40),
      preview: topDownPreview(schematic)
    });
  });

  app.get('/api/schematics/:id/download.schem', (req, res) => {
    if (!services.library || !services.library.loaded) return res.status(503).json({ ok: false, error: 'library not generated' });
    const design = services.library.get(req.params.id);
    if (!design) return res.status(404).json({ ok: false, error: 'unknown schematic' });
    const schematic = services.library.build(design.id);
    const buffer = toSpongeSchematic(schematic);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${attachmentFilename(design.id, '.schem')}"`);
    res.send(buffer);
  });

  // ---------------------------------------------------------------------
  // Custom schematic catalogue (import, edit, export, remove)
  // ---------------------------------------------------------------------
  const customStore = () => services.library && services.library.customStore;
  app.get('/api/building', (req, res) => {
    const store = customStore();
    const builds = [...(services.builders ? services.builders.values() : [])];
    const firstEngine = builds[0] && builds[0].engine ? builds[0].engine : null;
    res.json({
      ok: true,
      config: services.config?.building || {},
      registry: firstEngine ? firstEngine.registry.describe() : null,
      custom: store ? store.statsSummary() : null,
      library: services.library && services.library.loaded ? services.library.stats() : null,
      builds: builds.map((builder) => ({
        id: builder.id, name: builder.schematic.name, state: builder.status().state,
        percent: builder.status().percentComplete, tasks: builder.status().tasks,
        verification: builder.engine ? builder.engine.auditSummary() : null
      })),
      projects: services.construction ? services.construction.list() : []
    });
  });

  app.post('/api/schematics/scan', sameOrigin, rateLimit, (req, res) => {
    const store = customStore();
    if (!store) return res.status(503).json({ ok: false, error: 'custom schematic catalogue unavailable' });
    try {
      const result = store.scan({ persist: true });
      invalidate();
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/schematics/upload', sameOrigin, rateLimit, express.raw({ type: '*/*', limit: '20mb' }), (req, res) => {
    const store = customStore();
    if (!store) return res.status(503).json({ ok: false, error: 'custom schematic catalogue unavailable' });
    if (!req.body || !req.body.length) return res.status(400).json({ ok: false, error: 'empty upload' });
    const requested = String(req.query.filename || req.get('x-filename') || '').trim();
    // A filename is a label, never a path. Anything that changes under
    // sanitising is rejected instead of quietly stored and re-read later.
    const filename = requested ? sanitizeFilename(requested) : '';
    if (requested && filename !== requested) {
      return res.status(400).json({ ok: false, code: 'BAD_FILENAME', error: 'filename must be a plain file name (no directories or control characters)' });
    }
    const name = req.query.name ? String(req.query.name) : null;
    const licence = req.query.licence ? String(req.query.licence) : 'UNKNOWN';
    const source = req.query.source ? String(req.query.source) : 'upload';
    try {
      const result = store.importFile(req.body, { filename, name, licence, source, tags: ['uploaded'], force: req.query.force === 'true', persistFile: true });
      invalidate();
      if (!result.ok) return res.status(result.duplicate ? 409 : 422).json({ ok: false, error: result.error || result.reason, duplicate: Boolean(result.duplicate), existing: result.existing || null });
      return res.json({ ok: true, entry: result.entry, warnings: result.warnings || [] });
    } catch (err) {
      services.logger?.error(`schematic upload failed: ${err.message}`);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/schematics/:id/:action', sameOrigin, rateLimit, (req, res) => {
    const store = customStore();
    if (!store) return res.status(503).json({ ok: false, error: 'custom schematic catalogue unavailable' });
    const id = req.params.id;
    const action = req.params.action;
    try {
      let result;
      if (action === 'rename') result = store.rename(id, req.body?.name);
      else if (action === 'tag') result = store.tag(id, Array.isArray(req.body?.tags) ? req.body.tags : [req.body?.tag]);
      else if (action === 'licence') result = store.setLicence(id, req.body?.licence);
      else if (action === 'duplicate') result = store.duplicate(id, { name: req.body?.name });
      else if (action === 'reimport') result = store.reimport(id);
      else return res.status(404).json({ ok: false, error: `unknown custom schematic action ${action}` });
      invalidate();
      if (!result.ok) return res.status(422).json({ ok: false, error: result.error || result.reason || 'action failed' });
      return res.json({ ok: true, entry: result.entry || null });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/schematics/:id', sameOrigin, rateLimit, (req, res) => {
    const store = customStore();
    if (!store) return res.status(503).json({ ok: false, error: 'custom schematic catalogue unavailable' });
    const result = store.remove(req.params.id);
    invalidate();
    if (!result.ok) return res.status(404).json({ ok: false, error: result.error });
    return res.json({ ok: true, id: result.id });
  });

  app.get('/api/schematics/:id/export', (req, res) => {
    if (!services.library || !services.library.loaded) return res.status(503).json({ ok: false, error: 'library not generated' });
    const design = services.library.get(req.params.id);
    if (!design) return res.status(404).json({ ok: false, error: 'unknown schematic' });
    const format = String(req.query.format || 'sponge-schem');
    let buffer; let extension; let warnings = [];
    try {
      if (design.custom) {
        const store = customStore();
        if (!store) return res.status(503).json({ ok: false, error: 'custom schematic catalogue unavailable' });
        const result = store.export(req.params.id, format);
        if (!result.ok) return res.status(422).json({ ok: false, error: result.error });
        buffer = result.buffer; extension = result.extension;
      } else {
        const schematic = services.library.build(req.params.id);
        if (!schematic) return res.status(404).json({ ok: false, error: 'schematic data unavailable' });
        const result = exportSchematic(schematic, format);
        if (!result || !result.buffer) return res.status(422).json({ ok: false, error: (result && result.error) || 'export failed' });
        buffer = result.buffer; extension = result.extension; warnings = result.warnings || [];
      }
    } catch (err) {
      return res.status(422).json({ ok: false, error: err.message });
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${attachmentFilename(req.params.id, extension)}"`);
    if (warnings.length) res.setHeader('X-Export-Warnings', String(warnings.length));
    res.send(buffer);
  });

  // ---------------------------------------------------------------------
  // Per-build evidence and controls
  // ---------------------------------------------------------------------
  app.get('/api/builds/:id', (req, res) => {
    const builder = services.builders && (services.builders.get(req.params.id)
      || [...services.builders.values()].find((entry) => entry.id.startsWith(req.params.id)));
    if (!builder) return res.status(404).json({ ok: false, error: 'unknown build' });
    const statusFilter = req.query.status ? String(req.query.status).toUpperCase() : null;
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 200));
    const all = builder.engine ? builder.engine.blocks : [];
    const filtered = statusFilter ? all.filter((block) => block.status === statusFilter) : all;
    const page = filtered.slice(offset, offset + limit).map((block) => ({
      x: block.x, y: block.y, z: block.z, world: builder.engine.worldPos(block),
      block: block.canonical, phase: block.phase, status: block.status,
      attempts: block.attempts, error: block.lastError,
      observed: block.observed ? block.observed.name : null
    }));
    res.json({
      ok: true,
      build: builder.status(),
      verification: builder.verify(),
      tripleCheck: builder.tripleCheck(),
      analysis: builder.analysis,
      registry: builder.engine ? builder.engine.registry.describe() : null,
      blocks: { total: all.length, filtered: filtered.length, offset, limit, entries: page }
    });
  });

  app.post('/api/builds/:id/action', sameOrigin, rateLimit, async (req, res) => {
    const builder = services.builders && (services.builders.get(req.params.id)
      || [...services.builders.values()].find((entry) => entry.id.startsWith(req.params.id)));
    if (!builder) return res.status(404).json({ ok: false, error: 'unknown build' });
    const action = String(req.body?.action || '').toLowerCase();
    const steps = Math.min(500, Math.max(1, Number(req.body?.steps) || 40));
    const extras = req.body?.includeExtras === true ? ' extras' : '';
    const lines = {
      pause: `build pause ${builder.id}`,
      resume: `build resume ${builder.id}`,
      cancel: `build stop ${builder.id}`,
      stop: `build stop ${builder.id}`,
      verify: `build verify ${builder.id}`,
      repair: `build repair ${builder.id}${extras}`,
      run: `build run ${builder.id} ${steps}`
    };
    const line = lines[action];
    if (!line) return res.status(400).json({ ok: false, error: `unknown action ${action}` });
    if (!services.commands) return res.status(503).json({ ok: false, error: 'commands unavailable' });
    // The domain endpoint is not a confirmation bypass. These actions destroy
    // or place live world state, so the caller must opt in explicitly exactly
    // as the command line does; pause/resume/verify remain safe.
    const needsConfirmation = ['cancel', 'stop', 'repair', 'run'].includes(action);
    if (needsConfirmation && req.body?.confirm !== true) {
      return res.status(400).json({
        ok: false, code: 'CONFIRMATION_REQUIRED', requiresConfirmation: true,
        error: `build ${action} requires explicit confirmation`
      });
    }
    try {
      // Domain endpoint for the build card, but the action still goes through
      // the registry: the CLI and every button resolve to the same handler.
      const entry = await services.commands.execute(line, { source: 'dashboard', operator: 'dashboard', confirmed: needsConfirmation });
      invalidate();
      const payload = entry.result || { ok: false, error: entry.error || 'command failed' };
      if (payload.ok === false) return res.status(400).json({ ...payload, command: entry.line });
      return res.json({ ...payload, command: entry.line });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/events', worldRateLimit, (req, res) => {
    // Bound the number of live streams; each one holds a socket and a timer
    // reference for as long as the browser keeps it open. Above the cap the
    // client is told to come back instead of silently evicting somebody else.
    const maxClients = Math.max(1, Number(config.dashboard.maxSse) || 16);
    if (eventClients.size >= maxClients) {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ ok: false, code: 'SSE_LIMIT', error: `too many live streams (max ${maxClients}); retry shortly` });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 3000\n\n');
    // The state and world channels are independent: a snapshot failure must
    // not take the terrain pulse down with it (or vice versa).
    try {
      res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    } catch (err) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'state snapshot failed' })}\n\n`);
    }
    const clientState = { revision: null };
    try {
      const pulse = worldPulse(services);
      clientState.revision = pulse.revision;
      res.write(`event: world\ndata: ${JSON.stringify(pulse)}\n\n`);
    } catch (err) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'world pulse failed' })}\n\n`);
    }
    eventClients.set(res, clientState);
    startEventTimer();
    req.on('close', () => {
      eventClients.delete(res);
      if (!eventClients.size && eventTimer) {
        clearInterval(eventTimer);
        eventTimer = null;
      }
    });
  });

  // Legal SPA navigation that survived every API and static route. The
  // fallback is deliberately the last non-error middleware so a new API route
  // added above can never be swallowed by the HTML shell.
  app.use(serveShell);

  app.use((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    if (isApi) return res.status(404).json({ ok: false, error: 'not found', path: req.path });
    // A path with a filename extension is an asset/download request. Never
    // smuggle the HTML shell into a missing JavaScript, CSS or image URL.
    const assetLike = /\/[^/]*\.[^/]+$/.test(req.path);
    if (assetLike || !req.accepts('html')) return res.status(404).type('text').send('Not found');
    return res.status(404).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found · Chickenbots</title>
<meta name="chickenbots-build" content="${build.buildId}">
<link rel="stylesheet" href="/css/tokens.css?v=${build.frontendHash}">
<link rel="stylesheet" href="/css/components.css?v=${build.frontendHash}">
</head><body style="display:grid;place-items:center;min-height:100vh">
<main class="card" style="max-width:440px;margin:24px;padding:28px">
  <div class="eyebrow">Chickenbots</div>
  <h1 style="font-size:22px;margin:6px 0 4px">Page not found</h1>
  <p class="muted" style="margin-bottom:18px">No dashboard view matches <span class="mono">${escapeHtml(req.path)}</span>.</p>
  <a class="button button--primary" href="/">Return to overview</a>
</main></body></html>`);
  });

  // Never return Express's default HTML stack trace (which includes local
  // filesystem paths) to a network client. Error handling is the final layer
  // so failures in the 404 path are also converted to JSON.
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number(err.status || err.statusCode) || 500;
    const message = status === 413 ? 'request body too large' : status >= 500 ? 'internal server error' : (err.message || 'request failed');
    if (status >= 500) services.logger?.error(`dashboard request failed: ${err.message}`);
    if (res.headersSent) return res.end();
    // A malformed body is a client error with a stable code, not an anonymous
    // message that the browser has to pattern-match.
    const code = err.type === 'entity.parse.failed' ? 'BAD_JSON'
      : err.type === 'entity.too.large' ? 'BODY_TOO_LARGE'
        : status === 400 ? 'BAD_REQUEST' : undefined;
    return res.status(status).json({ ok: false, ...(code ? { code } : {}), error: message });
  });

  const bindProblem = dashboardBindProblem({ host, token: accessToken, allowInsecure: config.dashboard.allowInsecure });
  if (!accessToken && !LOOPBACK_HOSTS.has(String(host).toLowerCase()) && config.dashboard.allowInsecure === true) {
    services.logger?.warn(`dashboard is bound to ${host}:${port} without DASHBOARD_TOKEN because DASHBOARD_ALLOW_INSECURE=true; anyone who can reach this port can issue commands`);
  }

  const server = http.createServer(app);
  return {
    app,
    server,
    snapshot,
    invalidate,
    /** Browsers currently streaming state (0 = nobody is watching). */
    eventClientCount() { return eventClients.size; },
    /** When the API last served a request; 0 means never. */
    lastApiAt() { return lastApiActivityAt; },
    start() {
      return new Promise((resolve, reject) => {
        if (bindProblem) return reject(new Error(bindProblem));
        const onStartError = (err) => reject(err);
        server.once('error', onStartError);
        server.listen(port, host, () => {
          // The one-shot listener must go: leaving it attached swallowed the
          // first post-listen error into an already-resolved promise, and the
          // second one crashed the process with no listener at all.
          server.removeListener('error', onStartError);
          server.on('error', (err) => {
            services.logger?.error(`dashboard server error: ${err && err.message ? err.message : err}`);
          });
          const address = server.address();
          if (address && typeof address === 'object') listeningPort = address.port;
          resolve({ ok: true, host: address.address, port: address.port, url: `http://${host}:${address.port}`, build });
        });
      });
    },
    stop() {
      if (eventTimer) clearInterval(eventTimer);
      eventTimer = null;
      for (const client of eventClients) {
        try { client.end(); } catch (_) { /* already closed */ }
      }
      eventClients.clear();
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({ ok: true });
        };
        try { server.close(finish); } catch (_) { finish(); }
        // SSE and keep-alive browser connections otherwise make server.close()
        // wait forever, which in turn makes Ctrl+C look like it did nothing.
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        else if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
        const force = setTimeout(finish, 1500);
        if (force.unref) force.unref();
      });
    },
    get url() { return `http://${host}:${port}`; }
  };
}

/** Real top-down height map of the regenerated schematic, used for previews. */
function topDownPreview(schematic) {
  const { width, length } = schematic.dimensions;
  const cells = new Map();
  for (const [x, y, z, index] of schematic.blocks) {
    const name = schematic.palette[index];
    if (!name || name.includes('air')) continue;
    const key = `${x},${z}`;
    const existing = cells.get(key);
    if (!existing || y > existing.y) cells.set(key, { x, z, y, block: name });
  }
  const max = 2500;
  const stride = Math.max(1, Math.ceil(Math.sqrt(cells.size / max)));
  const sampled = [];
  for (const cell of cells.values()) {
    if (cell.x % stride || cell.z % stride) continue;
    sampled.push(cell);
  }
  return { width, length, height: schematic.dimensions.height, stride, cells: sampled };
}

module.exports = { createDashboard, dashboardBindProblem, worldSnapshot, attachmentFilename, SHELL_ROUTES };
