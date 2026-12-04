import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { request } from 'node:https';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { lanOrigin } from '../customer/lan.mjs';

// Never reuse an installed business: this test owns one newly created Docker
// project and verifies its identity again before removing its test volumes.
const root = path.resolve(import.meta.dirname, '../..');
const [zipFile, evidenceDirectory, referencePackage, ...extra] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.equal(process.version, 'v24.22.3');
assert.equal(process.env.POS_ACCEPTANCE_DISPOSABLE, '1', 'Run only on an explicitly enrolled disposable test computer, never a business PC.');
assert.ok(zipFile && evidenceDirectory && referencePackage && !extra.length
  && [zipFile, evidenceDirectory, referencePackage].every(file => path.isAbsolute(file)),
  'Use node scripts/smoothies/acceptance.mjs <absolute-final-zip> <absolute-evidence-directory> <absolute-built-package>.');
const work = path.join(root, '.staging-local');
await mkdir(work, { recursive: true });
await mkdir(evidenceDirectory, { recursive: true });
const scratch = await mkdtemp(path.join(work, 'smoothies-acceptance-'));
const packageRoot = path.join(scratch, 'extracted');
const fixture = path.join(scratch, 'installed');
const secret = randomBytes(4).toString('base64url');
assert.equal(secret.length, 6, 'Exercise the first-install password minimum.');
const env = { ...process.env, SMOOTHIES_ADMIN_PASSWORD: secret, POS_TEST_PORTABLE_HOME: fixture,
  POS_ACCEPTANCE_ARTIFACTS: evidenceDirectory };
const lan = process.env.POS_TEST_LAN_ORIGIN ? lanOrigin(process.env.POS_TEST_LAN_ORIGIN) : null;
if (lan) {
  assert.ok(['POS_TEST_LAN_CERT_FILE', 'POS_TEST_LAN_KEY_FILE', 'NODE_EXTRA_CA_CERTS'].every(name => path.isAbsolute(process.env[name] || '')),
    'LAN acceptance requires a provisioned IP certificate/key and trusted CA on the disposable runner. Never disable TLS verification.');
}
const ps = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
const powershell = path.join(process.env.WINDIR, 'System32/WindowsPowerShell/v1.0/powershell.exe');
const docker = (args, options = {}) => execFileSync('docker.exe', args,
  { windowsHide: true, encoding: 'utf8', ...options });
const list = args => docker(args).trim().split(/\r?\n/).filter(Boolean);
const filters = ['--filter', 'label=com.docker.compose.project=pos-smoothies'];
const containers = ['ps', '-aq', ...filters];
const volumes = ['volume', 'ls', '-q', ...filters];
assert.equal(list(containers).length, 0, 'An existing Smoothies project is present; leave its records intact.');
assert.equal(list(volumes).length, 0, 'Existing Smoothies volumes are present; never reset them for acceptance.');
const existingVolumeNames = list(['volume', 'ls', '-q']);
for (const logical of ['db-data', 'db-config', 'photos']) {
  assert.ok(!existingVolumeNames.includes(`pos-smoothies_${logical}`), 'A reserved Smoothies volume name already exists, including an unlabelled volume. Leave it intact.');
}
assert.ok(!(await fetch('http://127.0.0.1:3180/api/local-instance', { signal: AbortSignal.timeout(1500) }).catch(() => null)),
  'The Smoothies app test port must be unused.');
execFileSync(powershell, [...ps, path.join(import.meta.dirname, 'Extract-Smoothies-Update.ps1'),
  '-ZipPath', zipFile, '-Destination', packageRoot], { windowsHide: true, stdio: 'inherit' });
const release = JSON.parse(await readFile(path.join(packageRoot, 'release.json'), 'utf8'));
const referenceRelease = JSON.parse(await readFile(path.join(referencePackage, 'release.json'), 'utf8'));
assert.deepEqual(release, referenceRelease, 'The ZIP manifest must equal the reviewed build manifest.');
const referenceIndex = await readFile(path.join(referencePackage, 'SHA256.json'));
const filesSha256 = createHash('sha256').update(referenceIndex).digest('hex');
assert.equal(createHash('sha256').update(await readFile(path.join(packageRoot, 'SHA256.json'))).digest('hex'), filesSha256);
const { verifyPackage } = await import(pathToFileURL(path.join(packageRoot, 'app/scripts/smoothies/auto-update.mjs')));
const indexedRelease = { ...release, packageId: release.id, filesSha256 };
await verifyPackage(packageRoot, indexedRelease, release);
console.log('PASS: the exact ZIP matches the reviewed manifest/index and every extracted file hash; no extra files are present.');
assert.equal(release.product, 'smoothies');
assert.equal(release.sourceDirty, false);
assert.equal(release.familySourceDirty, false);
const node = path.join(packageRoot, 'node.exe');
assert.equal(execFileSync(node, ['-p', 'process.version'], { encoding: 'utf8', windowsHide: true }).trim(), 'v24.22.3');
const next = JSON.parse(await readFile(path.join(packageRoot, 'app/node_modules/next/package.json'), 'utf8'));
assert.equal(next.version, '16.4.6', 'The shipped server must carry the patched Next.js dependency.');
const bundledScripts = path.join(packageRoot, 'app/scripts/smoothies');
const bundledRequire = createRequire(path.join(bundledScripts, 'lan.mjs'));
const publisher = bundledRequire.resolve('@homebridge/ciao');
assert.ok(publisher.startsWith(path.join(bundledScripts, 'node_modules', '@homebridge', 'ciao') + path.sep),
  'Name publication must resolve from the extracted standalone package, not the source checkout.');
assert.equal(typeof bundledRequire('@homebridge/ciao').getResponder, 'function');
console.log('PASS: exact ZIP bundles its independent mDNS publisher and dependencies.');
const missingUsbPrinter = {
  queue: `Synthetic missing receipt queue ${randomBytes(8).toString('hex')}`,
  port: 'USB998', driver: 'Synthetic USB receipt driver',
  deviceInstanceId: 'USBPRINT\\SYNTHETIC_RECEIPT\\NONEXISTENT',
  title: 'Disposable USB readiness refusal',
  bytes: Buffer.from([0x1b, 0x40, 0x0a]).toString('base64'),
};
for (const target of [missingUsbPrinter, { ...missingUsbPrinter, port: 'COM4' }]) {
  const result = spawnSync(powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
      '-File', path.join(bundledScripts, 'Print-UsbReceipt.ps1')],
    { windowsHide: true, encoding: 'utf8', timeout: 25_000, input: JSON.stringify(target) + '\n' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, 'Unverified wired printer or invalid port must fail during prepare.');
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)), [{ state: 'error' }],
    'The extracted helper must refuse before ready without receiving any dispatch permission.');
}
console.log('PASS: exact ZIP USB helper rejects an absent synthetic USB printer and a serial port before ready.');
const receiptRenderer = path.join(bundledScripts, 'Render-LummaReceipt.ps1');
const graphicSale = {
  kind: 'sale', headings: [], testOnly: true,
  rows: [['brand', 'Lumma Fresh'], ['receipt-heading', 'TICKET DE VENTA'], ['separator', ''],
    ['mono', 'Folio 0001 · 03/12/2026'], ['drink', '1 × Smoothie de Plátano 16 oz', '$110.00'],
    ['modifier', 'Leche de almendras', '+$22.00'], ['modifier', 'Proteína de chocolate', '+$35.00'],
    ['separator', ''], ['receipt-total', 'TOTAL', '$167.00 MXN'], ['mono', 'Recibido', '$180.00 MXN'], ['heading', 'Cambio', '$13.00 MXN'],
    ['footer', 'Prol. 1 154, Aurora,'], ['footer', '87370 Heroica Matamoros, Tamps.']]
    .map(([style, text, amount = '']) => ({ style, text, amount })),
};
const graphicCut = {
  kind: 'cut', headings: [], testOnly: true,
  rows: [['brand', 'Lumma Fresh'], ['receipt-heading', 'CORTE DE CAJA (Z)'], ['separator', ''],
    ['mono', 'Folio: A2000000'], ['mono', 'Cajero: Caja de prueba'], ['mono', 'Apertura: 03/12/26, 9:00 a.m.'],
    ['mono', 'Cierre: 03/12/26, 5:00 p.m.'], ['separator', ''], ['heading', 'MOVIMIENTOS DEL TURNO'],
    ['heading', 'Ventas totales', '$3280.00 MXN'], ['mono', 'Fondo inicial', '$500.00 MXN'],
    ['mono', 'Ventas en efectivo', '$2460.00 MXN'], ['mono', 'Retiros / gastos', '-$120.00 MXN'],
    ['mono', '  Vasos y tapas', '$85.00 MXN'], ['mono', '  Hielo', '$35.00 MXN'], ['separator', ''],
    ['heading', 'ARQUEO DE EFECTIVO'], ['mono', 'Efectivo esperado', '$2840.00 MXN'],
    ['heading', 'Efectivo contado', '$2830.00 MXN'], ['receipt-total', 'DIFERENCIA', '-$10.00 MXN'],
    ['mono', 'Faltante de caja'], ['separator', ''], ['footer', 'Firma del cajero / responsable'],
    ['footer', '________________________'], ['footer', 'Documento de control interno.']]
    .map(([style, text, amount = '']) => ({ style, text, amount })),
};
const renderPacket = document => spawnSync(powershell,
  ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', receiptRenderer],
  { windowsHide: true, encoding: 'utf8', timeout: 12_000, input: JSON.stringify(document) + '\n' });
for (const document of [graphicSale, graphicCut]) {
  const raster = renderPacket(document);
  assert.ifError(raster.error);
  assert.equal(raster.status, 0, `The extracted Windows renderer and fonts must support ${document.kind} graphics.`);
  const packet = Buffer.from(raster.stdout.trim(), 'base64');
  assert.deepEqual([...packet.subarray(0, 2)], [27, 64]);
  let cursor = 2, rasterRows = 0, rasterHasInk = false;
  while (cursor + 8 <= packet.length && packet.readUInt32BE(cursor) === 0x1d763000) {
    assert.equal(packet.readUInt16LE(cursor + 4), 48, 'The exact bundle must draw 384-dot paper width.');
    const rows = packet.readUInt16LE(cursor + 6);
    assert.ok(rows > 0 && rows <= 96);
    rasterRows += rows;
    rasterHasInk ||= packet.subarray(cursor + 8, cursor + 8 + rows * 48).some(byte => byte > 0);
    cursor += 8 + rows * 48;
  }
  assert.equal(rasterRows, document.kind === 'sale' ? 782 : 892);
  assert.ok(rasterHasInk);
  assert.deepEqual([...packet.subarray(cursor)], [10, 10, 10, 10, 10]);
}
const unrenderable = renderPacket({ ...graphicSale, kind: 'invalid' });
assert.ifError(unrenderable.error);
assert.equal(unrenderable.status, 1);
assert.equal(unrenderable.stdout.trim(), '', 'An invalid graphic must emit no receipt bytes.');
console.log('PASS: the exact ZIP compiles the Windows renderer and emits synthetic 384-dot sale and cash-cut documents without accessing a printer.');
const install = () => execFileSync(powershell, [...ps, path.join(packageRoot, 'app/scripts/smoothies/Install-Smoothies.ps1'),
  '-DataDirectory', fixture, '-NoShortcuts', '-Offline'], { env, windowsHide: true, stdio: 'inherit' });
const base = 'http://127.0.0.1:3180';
const start = () => spawn(powershell, [...ps, path.join(fixture, 'Launch-Smoothies.ps1'), '-Background'],
  { env, windowsHide: true, stdio: 'inherit' });
const stop = () => execFileSync(powershell, [...ps, path.join(fixture, 'Launch-Smoothies.ps1'), '-Stop', '-Background'],
  { env, windowsHide: true, stdio: 'inherit' });
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitForExit(child, timeout = 20_000) {
  if (child.exitCode !== null) return child.exitCode;
  const completed = once(child, 'exit');
  const result = await Promise.race([completed, pause(timeout).then(() => null)]);
  assert.ok(result, 'The owned launcher must exit after its server stops.');
  return result[0];
}
async function ready(child) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const response = await fetch(`${base}/api/local-instance`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (response?.ok) {
      const identity = await response.json();
      assert.equal(identity.packageId, release.id);
      return identity;
    }
    if (child.exitCode !== null) break;
    await pause(500);
  }
  for (const file of ['inicio.log', 'servidor-error.log', 'servidor.log']) {
    console.log(await readFile(path.join(fixture, 'diagnostico', file), 'utf8').catch(() => ''));
  }
  throw Error('The extracted installer did not start its identified standalone server.');
}
async function verifyNamedFront() {
  const localHostname = 'lumma-acceptance.local';
  const { provisionSmoothiesLan } = await import(pathToFileURL(path.join(bundledScripts, 'provision-lan.mjs')));
  const certificate = await provisionSmoothiesLan({ origin: lan.origin, localHostname, directory: path.join(scratch, 'alias-certificate') });
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, lan.address, resolve);
  });
  const localPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const { startLanFront } = await import(pathToFileURL(path.join(packageRoot, 'app/scripts/customer/lan.mjs')));
  const alias = await startLanFront({ ...certificate, appPort: 3180, localPort });
  try {
    const ca = await readFile(path.join(path.dirname(certificate.publicCertificate), 'Smoothies-iPad-CA.pem'));
    const result = await new Promise((resolve, reject) => {
      const response = request({ hostname: lan.address, port: localPort, servername: localHostname,
        path: '/api/app-version', ca, headers: { host: new URL(alias.origin).host }, signal: AbortSignal.timeout(5000) }, incoming => {
        let text = '';
        incoming.setEncoding('utf8').on('data', chunk => { text += chunk; });
        incoming.on('end', () => resolve({ status: incoming.statusCode, text }));
        incoming.on('error', reject);
      });
      response.on('error', reject);
      response.end();
    });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.text).packageId, release.id);
    const numeric = await fetch(`${lan.origin}/api/app-version`, { signal: AbortSignal.timeout(5000) });
    assert.equal(numeric.status, 200);
    assert.equal((await numeric.json()).packageId, release.id);
    console.log('PASS: named and numeric trusted HTTPS reach the same installed package; name resolution remains a site check.');
  } finally { await alias.close(); }
}
let settings, launch;
try {
  if (lan) {
    await mkdir(fixture, { recursive: true });
    const settingsFile = path.join(fixture, 'instalacion.env');
    execFileSync(node, [path.join(packageRoot, 'app/scripts/smoothies/provision-supabase.mjs'), settingsFile], { env, windowsHide: true, stdio: 'inherit' });
    const values = { SMOOTHIES_LAN_ORIGIN: lan.origin, SMOOTHIES_LAN_CERT_FILE: env.POS_TEST_LAN_CERT_FILE,
      SMOOTHIES_LAN_KEY_FILE: env.POS_TEST_LAN_KEY_FILE };
    for (const value of Object.values(values)) assert.ok(!/[\r\n"]/.test(value));
    await writeFile(settingsFile, (await readFile(settingsFile, 'utf8')) + '\n' + Object.entries(values).map(([key, value]) => `${key}="${value}"`).join('\n') + '\n');
  }
  install();
  settings = parseEnv(await readFile(path.join(fixture, 'instalacion.env'), 'utf8'));
  await verifyPackage(path.join(fixture, 'versiones', release.id), indexedRelease, release);
  const privateBefore = await readFile(path.join(fixture, 'instalacion.env'));
  const startup = await readFile(path.join(fixture, 'caja.env'), 'utf8');
  if (lan) assert.ok(startup.includes(lan.origin), 'Installed launcher must retain the actual HTTPS front configuration.');
  assert.equal(settings.SMOOTHIES_MANAGED_SUPABASE, '1');
  assert.ok(!startup.includes(secret) && !startup.includes('SMOOTHIES_DATABASE_URL'));
  console.log('PASS: exact ZIP installs with its bundled Node and generates private local configuration.');
  launch = start();
  const identity = await ready(launch);
  const competing = start();
  assert.equal(await waitForExit(competing), 0);
  assert.equal((await ready(launch)).instanceToken, identity.instanceToken);
  console.log('PASS: competing launch reuses the same identified app instance.');
  if (lan) await verifyNamedFront();
  const ui = path.join(import.meta.dirname, 'acceptance-ui.mjs');
  execFileSync(node, [ui], { env, windowsHide: true, stdio: 'inherit', cwd: root });
  const keyBefore = await readFile(path.join(fixture, 'clave/recuperacion.key'));
  stop();
  assert.equal(await waitForExit(launch), 0);
  if (process.env.POS_TEST_BACKUP_EXPORT_DIR) {
    const pending = JSON.parse(await readFile(path.join(evidenceDirectory, 'external-copy-fixture.json'), 'utf8'));
    assert.ok(pending.copiedInitially && pending.unavailablePreservedLocal);
    launch = start(); await ready(launch);
    let copied = false;
    for (let attempt = 0; attempt < 120; attempt++) {
      const status = JSON.parse(await readFile(path.join(fixture, 'respaldos/status.json'), 'utf8'));
      assert.equal(status.lastSuccess.filename, pending.filename, 'Startup retry must reuse the original verified archive, not take another snapshot.');
      if (status.externalCopy?.state === 'copied' && status.externalCopy.lastSuccess?.sha256 === pending.sha256) { copied = true; break; }
      await pause(500);
    }
    assert.ok(copied, 'Installed startup scheduler must retry the external copy after its media returns.');
    assert.equal(createHash('sha256').update(await readFile(path.join(process.env.POS_TEST_BACKUP_EXPORT_DIR, pending.filename))).digest('hex'), pending.sha256);
    console.log('PASS: installed restart retries the same verified archive after external media returns.');
    stop(); assert.equal(await waitForExit(launch), 0);
  }
  execFileSync(node, [`--env-file=${path.join(fixture, 'instalacion.env')}`,
    `--env-file=${path.join(fixture, 'caja.env')}`, path.join(import.meta.dirname, 'acceptance-update.mjs'),
    fixture, packageRoot, evidenceDirectory], { env, windowsHide: true, stdio: 'inherit', cwd: root });
  const compose = ['compose', '--project-name', 'pos-smoothies', '-f', settings.SMOOTHIES_COMPOSE_FILE];
  docker([...compose, 'stop'], { stdio: 'inherit' });
  launch = start();
  assert.notEqual((await ready(launch)).instanceToken, identity.instanceToken);
  stop();
  assert.equal(await waitForExit(launch), 0);
  install();
  launch = start();
  await ready(launch);
  assert.deepEqual(await readFile(path.join(fixture, 'instalacion.env')), privateBefore);
  assert.deepEqual(await readFile(path.join(fixture, 'clave/recuperacion.key')), keyBefore);
  const login = await fetch(settings.SMOOTHIES_API_URL + '/auth/v1/token?grant_type=password', {
    method: 'POST', headers: { apikey: settings.SMOOTHIES_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@smoothies.local', password: secret }),
  });
  assert.equal(login.status, 200);
  const { access_token } = await login.json();
  const orders = await fetch(settings.SMOOTHIES_API_URL + '/rest/v1/orders?select=id,ticket_number', {
    headers: { apikey: settings.SMOOTHIES_ANON_KEY, Authorization: `Bearer ${access_token}` },
  });
  assert.equal(orders.status, 200);
  assert.equal((await orders.json()).length, 1);
  console.log('PASS: stopped Docker, restart, authentication and installer repair retain the sale and private recovery material.');
  stop();
  assert.equal(await waitForExit(launch), 0);
  // Verify the runtime-touched installed release, not only its original ZIP.
  // Startup, signed update, restart and repair must preserve the exact file set.
  await verifyPackage(path.join(fixture, 'versiones', release.id), indexedRelease, release);
  console.log('PASS: the installed release retains its exact indexed files after startup, update, restart, repair and final stop.');
  await writeFile(path.join(evidenceDirectory, 'acceptance.json'), JSON.stringify({
    result: 'pass', completedAt: new Date().toISOString(), version: release.appVersion, lanHttps: Boolean(lan), actualDeviceAcceptance: 'pending',
    sourceCommit: release.sourceCommit, familyRelease: release.familyRelease, packageId: release.id,
    next: next.version, node: process.versions.node, zipSha256: createHash('sha256').update(await readFile(zipFile)).digest('hex'), filesSha256,
    checks: ['zip-build-equality', 'complete-file-index', 'exact-zip-install', 'bundled-local-name-publisher',
      'wired-usb-helper-refuses-unknown', 'bundled-raster-receipt', 'bundled-raster-cash-cut',
      ...(lan ? ['named-https-with-ip-fallback'] : []), 'private-config', 'launch-reuse', 'browser-offline', 'json-import',
      'opening-counts', 'photos', 'private-recipes', 'extra-scope', 'weekly-special', 'cash-sale',
      'peso-change-before-payment', 'login-profile-retry', 'saved-sale-detail', 'stored-nonfiscal-reprint', 'saved-cut-pc-print',
      'closing', 'gzip', 'backup-attachment', 'full-restore', 'signed-live-update', 'docker-restart', 'installer-repair',
      ...(process.env.POS_TEST_BACKUP_EXPORT_DIR ? ['external-ciphertext-copy', 'external-copy-failure-local-preserved', 'external-copy-restart-retry'] : [])],
  }, null, 2));
} finally {
  settings ||= await readFile(path.join(fixture, 'instalacion.env'), 'utf8').then(parseEnv).catch(() => null);
  if (launch && launch.exitCode === null) {
    try { stop(); await waitForExit(launch); }
    catch { execFileSync('taskkill.exe', ['/PID', String(launch.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); }
  }
  if (settings) {
    const owned = ['--filter', `label=mx.pos-smoothies.instance=${settings.SMOOTHIES_SUPABASE_INSTANCE}`];
    assert.deepEqual(list([...containers, ...owned]).sort(), list(containers).sort(), 'Refuse to remove unowned Docker containers.');
    assert.deepEqual(list([...volumes, ...owned]).sort(), list(volumes).sort(), 'Refuse to remove unowned Docker volumes.');
    docker(['compose', '--project-name', 'pos-smoothies', '-f', settings.SMOOTHIES_COMPOSE_FILE, 'down', '--volumes'], { stdio: 'inherit' });
  }
}
