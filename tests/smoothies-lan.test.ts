import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { request } from 'node:https';
import { createServer as netServer } from 'node:net';
import { X509Certificate, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { provisionSmoothiesLan } from '../scripts/smoothies/provision-lan.mjs';
import { openSmoothiesLan, prepareSmoothiesPublisher, readSmoothiesLan } from '../scripts/smoothies/lan.mjs';
import { lanLocalHostname, lanPathAllowed, startLanFront } from '../scripts/customer/lan.mjs';

const ip = '192.168.245.10';
const localHostname = 'lummafresh.local';
const syntheticInterfaces = { fixture: [{ address: ip, internal: false, family: 'IPv4' as const,
  netmask: '255.255.255.0', cidr: `${ip}/24`, mac: '00:00:00:00:00:00' }] };
const envFor = (config: { origin: string; certFile: string; keyFile: string }) => ({ SMOOTHIES_LAN_ORIGIN: config.origin,
  SMOOTHIES_LAN_CERT_FILE: config.certFile, SMOOTHIES_LAN_KEY_FILE: config.keyFile });

test('retained loopback settings remain supported, partial or nonprivate LAN settings refuse', async () => {
  assert.equal(await readSmoothiesLan({}), null);
  await assert.rejects(readSmoothiesLan({ SMOOTHIES_LAN_ORIGIN: `https://${ip}:3443` }), /incompleta/);
  await assert.rejects(readSmoothiesLan({ SMOOTHIES_LAN_ORIGIN: 'https://8.8.8.8:3443', SMOOTHIES_LAN_CERT_FILE: 'x', SMOOTHIES_LAN_KEY_FILE: 'y' }), /private/);
  assert.equal(lanLocalHostname(localHostname), localHostname);
  for (const value of ['*.local', 'https://lummafresh.local', 'lummafresh.local:443', 'lummafresh.local.other', 'admin.lummafresh.local']) {
    assert.throws(() => lanLocalHostname(value), /nombre local/);
  }
  for (const route of ['/ops-demo', '/api/ops-demo/access', '/api/local-instance', '/api/demo/reset']) assert.equal(lanPathAllowed(route), false);
  assert.equal(lanPathAllowed('/api/backend/rest/v1/products'), true);
});

test('the optional advertiser uses only the POS IP and tolerates a failed goodbye packet', async () => {
  const serviceEvents = new EventEmitter();
  let announced = false, withdrawals = 0;
  const publisher = await prepareSmoothiesPublisher({ address: ip, localHostname }, (options: unknown) => {
    assert.deepEqual(options, { interface: ip, disableIpv6: true });
    return {
      createService(options: unknown) {
        assert.deepEqual(options, { name: 'lummafresh', hostname: 'lummafresh', type: 'https', port: 443,
          restrictedAddresses: [ip], disabledIpv6: true });
        return {
          once: serviceEvents.once.bind(serviceEvents),
          async advertise() { announced = true; },
          getHostname: () => `${localHostname}.`,
        };
      },
      async shutdown() {
        withdrawals++;
        announced = false;
        throw new Error('Synthetic mDNS goodbye failure');
      },
    };
  });
  assert.equal(announced, false);
  await publisher.start();
  assert.equal(announced, true);
  await publisher.close();
  await publisher.close();
  assert.equal(announced, false);
  assert.equal(withdrawals, 1);
});

test('actual PS5.1 setup reuses trust, renews immutable IP certificates and rejects altered keys',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'smoothies-lan-setup-')), sourceRoot = path.join(base, 'app');
    await mkdir(sourceRoot);
    const options = { origin: `https://${ip}:3443`, directory: path.join(base, 'https'), sourceRoot, interfaces: syntheticInterfaces };
    const first = await provisionSmoothiesLan(options);
    const cert = new X509Certificate(await readFile(first.certFile)), key = createPrivateKey(await readFile(first.keyFile));
    assert.equal(cert.checkIP(ip), ip); assert.ok(cert.checkPrivateKey(key));
    assert.equal(cert.publicKey.asymmetricKeyDetails?.modulusLength, 2048);
    assert.ok(Date.parse(cert.validTo) - Date.parse(cert.validFrom) <= 366 * 86_400_000);
    const firstKey = await readFile(first.keyFile);
    const reused = await provisionSmoothiesLan(options);
    assert.equal(reused.existing, true); assert.equal(reused.certFile, first.certFile);
    await assert.rejects(provisionSmoothiesLan({ ...options, localHostname }), /Renueva/);
    const renewed = await provisionSmoothiesLan({ ...options, localHostname, renew: true });
    assert.equal(renewed.fingerprint, first.fingerprint);
    assert.notEqual(renewed.certFile, first.certFile);
    assert.deepEqual(await readFile(first.keyFile), firstKey);
    const dualCertificate = new X509Certificate(await readFile(renewed.certFile));
    assert.equal(dualCertificate.checkIP(ip), ip);
    assert.equal(dualCertificate.checkHost(localHostname, { subject: 'never' }), localHostname);
    const retainedHostname = await provisionSmoothiesLan(options);
    assert.equal(retainedHostname.localHostname, localHostname);
    assert.equal(retainedHostname.certFile, renewed.certFile);
    await assert.rejects(readSmoothiesLan(envFor(first), { sourceRoot, interfaces: {} }), /no pertenece/);
    await assert.rejects(provisionSmoothiesLan({ ...options, origin: 'https://192.168.245.11:3443',
      interfaces: { fixture: [{ ...syntheticInterfaces.fixture[0], address: '192.168.245.11' }] } }), /IP/);
    await writeFile(renewed.keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    await assert.rejects(readSmoothiesLan(envFor(renewed), { sourceRoot, interfaces: syntheticInterfaces }), /no corresponde/);
  });

test('real HTTPS front accepts the generated CA and forwards only the intended app surface',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
    const address = Object.values(networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal &&
      /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(item.address))?.address;
    if (!address) { t.skip('No private IPv4 interface is present in this test host.'); return; }
    const reservations = [netServer(), netServer()];
    await Promise.all(reservations.map(server => new Promise<void>(resolve => server.listen(0, address, resolve))));
    const [port, localPort] = reservations.map(server => {
      const bound = server.address(); assert.ok(bound && typeof bound === 'object'); return bound.port;
    });
    await Promise.all(reservations.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    const base = await mkdtemp(path.join(tmpdir(), 'smoothies-lan-front-'));
    const config = await provisionSmoothiesLan({ origin: `https://${address}:${port}`, localHostname, directory: path.join(base, 'https') });
    const app = createServer((incoming, response) => {
      if (incoming.url === '/redirect') {
        response.writeHead(302, { location: `${config.origin}/login` }).end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ path: incoming.url, host: incoming.headers.host, origin: incoming.headers.origin,
        forwarded: incoming.headers['x-forwarded-proto'], launch: incoming.headers['x-pos-launch-token'] }));
    });
    await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
    const appAddress = app.address(); assert.ok(appAddress && typeof appAddress === 'object');
    const options = { origin: config.origin, appPort: appAddress.port, certFile: config.certFile, keyFile: config.keyFile };
    const front = await startLanFront(options);
    const ca = new X509Certificate(await readFile(config.publicCertificate)).toString();
    const send = (url: string, named?: { host: string; origin?: string }) =>
      new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
      const response = request(url, { ca, method: named?.origin ? 'POST' : 'GET',
        ...(named ? { servername: localHostname } : {}),
        headers: { 'x-pos-launch-token': 'must-not-forward', ...named } }, stream => {
        let body = ''; stream.on('data', data => { body += data; });
        stream.on('end', () => resolve({ status: stream.statusCode!, body, location: stream.headers.location }));
      }); response.on('error', reject); response.end();
    });
    try {
      const response = await send(`${config.origin}/api/backend/auth/v1/token`);
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(response.body), { path: '/api/backend/auth/v1/token', host: new URL(config.origin).host, forwarded: 'https' });
      assert.equal((await send(`${config.origin}/api/local-instance`)).status, 404);
      assert.equal((await send(`${config.origin}/ops-demo`)).status, 404);
      const alias = await startLanFront({ ...options, localHostname, localPort });
      try {
        const localIp = `https://${address}:${localPort}`;
        const host = new URL(alias.origin).host;
        const aliased = await send(`${localIp}/api/printing`, { host, origin: alias.origin });
        assert.equal(aliased.status, 200);
        assert.equal(JSON.parse(aliased.body).origin, config.origin);
        assert.equal(JSON.parse(aliased.body).host, new URL(config.origin).host);
        assert.equal((await send(`${localIp}/api/printing`, { host, origin: config.origin })).status, 403);
        assert.equal((await send(`${localIp}/api/printing`, { host: new URL(config.origin).host })).status, 404);
        assert.equal((await send(`${localIp}/api/local-instance`, { host })).status, 404);
        assert.equal((await send(`${localIp}/redirect`, { host })).location, `${alias.origin}/login`);
      } finally { await alias.close(); }
      assert.equal((await send(`${config.origin}/`)).status, 200);
    } finally { await front.close(); await new Promise<void>(resolve => app.close(() => resolve())); }
    const fallback = await openSmoothiesLan({ ...config, localHostname: 'different-name.local' });
    assert.ok(fallback);
    assert.equal(fallback.server.listening, true);
    assert.equal(fallback.origin, config.origin);
    await fallback.close();
  });
