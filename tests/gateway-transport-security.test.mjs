import './isolate-environment.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GATEWAY_ALLOW_INSECURE_ENV,
  assertSecureGatewayTransport,
  isLoopbackHostname,
  parseGatewayBaseUrl,
} from '../identifiers.js';
import { discoverGatewayCapabilities } from '../gateway-capabilities.js';

test('plain http is accepted only for loopback Gateway hosts', () => {
  for (const value of [
    'http://127.0.0.1:18789',
    'http://127.1.2.3:18789/base',
    'http://localhost:18789',
    'http://gateway.localhost:18789',
    'http://[::1]:18789',
    'https://gateway.example',
    'https://192.168.1.20:18789',
  ]) {
    assert.ok(parseGatewayBaseUrl(value, 'OPENCLAW_GATEWAY_URL', { env: {} }), value);
  }

  for (const value of [
    'http://192.168.1.20:18789',
    'http://10.0.0.5',
    'http://gateway.lan:18789',
    'http://127.0.0.1.attacker.example',
    'http://[fe80::1]:18789',
  ]) {
    assert.throws(
      () => parseGatewayBaseUrl(value, 'OPENCLAW_GATEWAY_URL', { env: {} }),
      /OPENCLAW_GATEWAY_URL uses plain http: for non-loopback host .*OPENCLAW_GATEWAY_ALLOW_INSECURE=1/,
      value,
    );
  }
});

test('OPENCLAW_GATEWAY_ALLOW_INSECURE=1 is the explicit opt-in for plain http on another host', () => {
  assert.equal(GATEWAY_ALLOW_INSECURE_ENV, 'OPENCLAW_GATEWAY_ALLOW_INSECURE');
  const parsed = parseGatewayBaseUrl('http://192.168.1.20:18789', 'OPENCLAW_GATEWAY_URL', {
    env: { OPENCLAW_GATEWAY_ALLOW_INSECURE: '1' },
  });
  assert.equal(parsed.href, 'http://192.168.1.20:18789/');
  for (const value of ['true', 'yes', '0', '']) {
    assert.throws(() => assertSecureGatewayTransport(new URL('http://192.168.1.20'), 'x', {
      OPENCLAW_GATEWAY_ALLOW_INSECURE: value,
    }), /plain http/);
  }
});

test('loopback detection does not trust look-alike hostnames', () => {
  assert.equal(isLoopbackHostname('127.0.0.1'), true);
  assert.equal(isLoopbackHostname('LOCALHOST'), true);
  assert.equal(isLoopbackHostname('[::1]'), true);
  assert.equal(isLoopbackHostname('localhost.attacker.example'), false);
  assert.equal(isLoopbackHostname('127.0.0.1.nip.io'), false);
  assert.equal(isLoopbackHostname('128.0.0.1'), false);
});

test('capability discovery refuses a plain http non-loopback Gateway before any request', async () => {
  const saved = process.env.OPENCLAW_GATEWAY_ALLOW_INSECURE;
  delete process.env.OPENCLAW_GATEWAY_ALLOW_INSECURE;
  let fetched = false;
  try {
    await assert.rejects(
      discoverGatewayCapabilities({
        gatewayUrl: 'http://192.168.1.20:18789',
        fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); },
        forceRefresh: true,
      }),
      error => error.code === 'GATEWAY_CAPABILITY_DISCOVERY_INSECURE_URL',
    );
  } finally {
    if (saved !== undefined) process.env.OPENCLAW_GATEWAY_ALLOW_INSECURE = saved;
  }
  assert.equal(fetched, false);
});
