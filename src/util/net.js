'use strict';

/**
 * Host and origin helpers.
 *
 * The dashboard is a command surface, so its Host header matters: a name that
 * resolves to 127.0.0.1 (DNS rebinding) must not be treated as loopback just
 * because the socket came from the local machine. These helpers are the single
 * definition of "loopback" and "allowed host" used by the server, the startup
 * guard and config validation.
 */

const net = require('net');

const LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain']);

/**
 * Lower-case a host, strip brackets, a trailing dot, and any `:port` suffix.
 * IPv6 literals that contain several colons are left intact.
 */
function normalizeHost(value) {
  let host = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) host = host.slice(1, end);
  } else {
    const colons = (host.match(/:/g) || []).length;
    if (colons === 1) host = host.slice(0, host.lastIndexOf(':'));
  }
  host = host.replace(/\.$/, '');
  return host;
}

/** Split `host[:port]`, honouring bracketed IPv6 literals. */
function splitHostPort(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  if (!raw) return { hostname: '', port: '' };
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end > 0) {
      const hostname = raw.slice(1, end).toLowerCase();
      const rest = raw.slice(end + 1);
      const port = rest.startsWith(':') ? rest.slice(1) : '';
      return { hostname, port: /^\d+$/.test(port) ? port : '' };
    }
  }
  const colons = (raw.match(/:/g) || []).length;
  if (colons === 1) {
    const index = raw.lastIndexOf(':');
    const port = raw.slice(index + 1);
    if (/^\d+$/.test(port)) return { hostname: raw.slice(0, index).toLowerCase(), port };
  }
  return { hostname: raw.toLowerCase(), port: '' };
}

function isIpv6Loopback(host) {
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  // Safari/Chrome may expand the literal; compare without leading zeros.
  const groups = host.split(':');
  if (groups.length !== 8) return false;
  return groups.slice(0, 7).every((group) => /^0*$/.test(group)) && groups[7] === '1';
}

/** True for any loopback address: `127.0.0.0/8`, `::1`, `localhost`. */
function isLoopbackHost(value) {
  const host = normalizeHost(value);
  if (!host) return false;
  if (LOOPBACK_NAMES.has(host) || host.endsWith('.localhost')) return true;
  const family = net.isIP(host);
  if (family === 4) return host.startsWith('127.');
  if (family === 6) {
    if (isIpv6Loopback(host)) return true;
    // IPv4-mapped loopback, e.g. ::ffff:127.0.0.1
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return Boolean(mapped && mapped[1].startsWith('127.'));
  }
  return false;
}

/**
 * Is this `Host` header acceptable?
 *
 * Allowed: loopback names/addresses on the bound port (any port when `port` is
 * null), the configured bind host, and any explicit `allowed` entry. Entries may
 * include a port; when they do, the port must match too.
 */
function isAllowedHost(value, { allowed = [], port = null } = {}) {
  const parsed = splitHostPort(value);
  if (!parsed.hostname) return false;
  const effectivePort = parsed.port || (port === null || port === undefined ? '' : String(port));
  const matches = (entry) => {
    const candidate = splitHostPort(String(entry || ''));
    if (!candidate.hostname) return false;
    // `*.example.com` allows any subdomain of example.com, never the bare
    // domain and never a look-alike such as example.com.evil.test.
    if (candidate.hostname.startsWith('*.')) {
      const suffix = candidate.hostname.slice(1);
      const host = parsed.hostname;
      if (!host.endsWith(suffix) || host === suffix.slice(1)) return false;
      return !candidate.port || candidate.port === effectivePort;
    }
    const sameHost = candidate.hostname === parsed.hostname
      || normalizeHost(candidate.hostname) === normalizeHost(parsed.hostname);
    if (!sameHost) return false;
    if (!candidate.port) return true;
    return candidate.port === effectivePort;
  };
  if (allowed.some(matches)) return true;
  if (isLoopbackHost(parsed.hostname)) return true;
  return false;
}

module.exports = {
  LOOPBACK_NAMES,
  normalizeHost,
  splitHostPort,
  isLoopbackHost,
  isAllowedHost
};
