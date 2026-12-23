'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeHost, splitHostPort, isLoopbackHost, isAllowedHost } = require('../src/util/net');

test('loopback detection covers 127/8, IPv6 forms and localhost', () => {
  for (const host of ['127.0.0.1', '127.5.5.5', '127.0.0.1:3000', '[::1]', '[::1]:3000', '::1', '0:0:0:0:0:0:0:1', 'localhost', 'LOCALHOST.']) {
    assert.equal(isLoopbackHost(host), true, `${host} should be loopback`);
  }
  for (const host of ['attacker.example', '127.0.0.1.evil.com', 'evil.test:3999', '10.0.0.5', '::2', '']) {
    assert.equal(isLoopbackHost(host), false, `${host} must not be loopback`);
  }
});

test('host headers are split without breaking IPv6 literals', () => {
  assert.deepEqual(splitHostPort('[::1]:3000'), { hostname: '::1', port: '3000' });
  assert.deepEqual(splitHostPort('localhost:3000'), { hostname: 'localhost', port: '3000' });
  assert.deepEqual(splitHostPort('::1'), { hostname: '::1', port: '' });
  assert.deepEqual(splitHostPort('box.local'), { hostname: 'box.local', port: '' });
  assert.equal(normalizeHost('[::1]:3000'), '::1');
  assert.equal(normalizeHost('Host.Name.'), 'host.name');
});

test('the allow-list accepts loopback plus explicit entries only', () => {
  assert.equal(isAllowedHost('127.0.0.1:3000'), true);
  assert.equal(isAllowedHost('localhost:3000'), true);
  assert.equal(isAllowedHost('[::1]:3000'), true);
  assert.equal(isAllowedHost('evil.test:3999'), false, 'a rebinding host is refused');
  assert.equal(isAllowedHost('preview-3000.sandbox.example', { allowed: ['preview-3000.sandbox.example'] }), true);
  assert.equal(isAllowedHost('preview-3000.sandbox.example:3199', { allowed: ['preview-3000.sandbox.example:3199'] }), true);
  assert.equal(isAllowedHost('preview-3000.sandbox.example:9999', { allowed: ['preview-3000.sandbox.example:3199'] }), false, 'the port must match when the entry has one');
  assert.equal(isAllowedHost(''), false);
});

test('a *. wildcard allows the domain\'s subdomains only', () => {
  const allowed = ['*.e2b.app'];
  assert.equal(isAllowedHost('3199-abc.e2b.app', { allowed, port: 3199 }), true);
  assert.equal(isAllowedHost('3199-abc.e2b.app:443', { allowed, port: 3199 }), true, 'a host-only entry matches any port');
  assert.equal(isAllowedHost('e2b.app', { allowed, port: 3199 }), false, 'the bare domain is not a subdomain');
  assert.equal(isAllowedHost('e2b.app.evil.test', { allowed, port: 3199 }), false);
  assert.equal(isAllowedHost('evil.test', { allowed, port: 3199 }), false);
  assert.equal(isAllowedHost('3199-abc.e2b.app', { allowed: ['*.e2b.app:8443'], port: 3199 }), false, 'a wildcard with a port still checks it');
});
