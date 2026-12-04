import { packageVersion } from '../releases/version-info.mjs';
import { operationsDemoFile } from '../operations/package-policy.mjs';
import { canonicalDatabaseText, packageDatabaseContract } from './database-contract.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const source = path.resolve(import.meta.dirname, '../..');
const output = process.argv[2];
assert.ok(process.platform === 'win32' && process.arch === 'x64');
assert.equal(process.version, 'v24.22.3', 'Empaqueta con Node 24.22.3 x64.');
assert.ok(output && path.isAbsolute(output) && !existsSync(output), 'Indica una carpeta de salida nueva y absoluta.');
const nodeLicense = process.env.SMOOTHIES_NODE_LICENSE || path.join(path.dirname(process.execPath), 'LICENSE');
assert.ok(existsSync(nodeLicense), 'Hace falta la licencia del runtime oficial de Node.');
const versionMetadata = packageVersion('smoothies', source);
const stage = mkdtempSync(path.join(source, '.build-check-smoothies-'));
const runtimePath = path.join(output, 'app');

function copy(src, into, names) {
  for (const name of names) {
    const target = path.join(into, name);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(src, name), target, { recursive: true, dereference: true, filter: file => !path.basename(file).startsWith('.env') && !operationsDemoFile(path.relative(src, file)) });
  }
}

function linkDependencies(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const input = path.join(from, entry.name);
    const destination = path.join(to, entry.name);
    if (entry.isDirectory()) linkDependencies(input, destination);
    else if (entry.isSymbolicLink()) cpSync(input, destination, { recursive: true, dereference: true });
    else linkSync(input, destination);
  }
}

const copied = new Map();
function runtimeDependency(name, parent = path.join(source, 'package.json'), modules = path.join(runtimePath, 'node_modules')) {
  const resolver = createRequire(parent);
  const folder = resolver.resolve.paths(name)?.map(directory => path.join(directory, name))
    .find(directory => existsSync(path.join(directory, 'package.json')));
  assert.ok(folder, `No se encontró el paquete ${name}.`);
  const manifest = JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8'));
  const target = path.join(modules, name);
  if (copied.has(target)) {
    assert.equal(copied.get(target), manifest.version, `Versiones incompatibles de ${name}.`);
    return;
  }
  copied.set(target, manifest.version);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(folder, target, { recursive: true, dereference: true, filter: file => path.basename(file) !== 'node_modules' });
  for (const dependency of Object.keys(manifest.dependencies || {})) runtimeDependency(dependency, path.join(folder, 'package.json'), modules);
}

try {
  copy(source, stage, ['app','components','lib','public','store','types','config/cafe-printers.json','config/receipt-branding.json',
    'instrumentation.ts','middleware.ts','next.config.ts','postcss.config.mjs','tsconfig.json','package.json','package-lock.json']);
  linkDependencies(path.join(source, 'node_modules'), path.join(stage, 'node_modules'));
  const env = { ...process.env, NEXT_PUBLIC_POS_PROFILE: 'smoothies', NEXT_TELEMETRY_DISABLED: '1', POS_RELEASE_BUILD: '1', NEXT_PUBLIC_SMOOTHIES_PORTABLE: '1',
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:58000', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'smoothies-runtime-config' };
  delete env.NEXT_PUBLIC_POS_OPS_DEMO; delete env.POS_OPS_DEMO_ACCESS_FILE; delete env.POS_OPS_DEMO_TOKEN;
  for (const key of Object.keys(env)) {
    if (/^SMOOTHIES_|^SUPABASE_|^POS_(?:CLIP|PRINT|BACKUP|DATABASE|RECEIPT|LAUNCH)/.test(key)) delete env[key];
  }
  delete env.POS_LAN_MODE; delete env.POS_PUBLIC_ORIGIN;
  const result = spawnSync(process.execPath, [path.join(stage, 'node_modules/next/dist/bin/next'), 'build', '--webpack'],
    { cwd: stage, env, stdio: 'inherit' });
  assert.equal(result.status, 0, 'No se generó el paquete de producción.');
  assert.ok(!Object.keys(JSON.parse(readFileSync(path.join(stage, '.next/server/app-paths-manifest.json'), 'utf8'))).some(route => /(?:^|\/)ops-demo(?:\/|$)/.test(route)), 'Operational demo routes must be physically absent from customer builds.');
  const standalone = path.join(stage, '.next/standalone');
  assert.ok(existsSync(path.join(standalone, 'server.js')), 'Falta el servidor portable de Next.');
  cpSync(standalone, runtimePath, { recursive: true, dereference: true, filter: file => !path.basename(file).startsWith('.env') });
  copy(stage, runtimePath, ['public', '.next/static']);
  for (const cafeAsset of ['receipt-branding', 'favicon.ico', 'manifest.json']) {
    rmSync(path.join(runtimePath, 'public', cafeAsset), { recursive: true, force: true });
  }
  copy(source, runtimePath, ['supabase/migrations', 'supabase/smoothies', 'supabase/schema.snapshot.json',
    'scripts/printing/windows-print.ps1', 'scripts/printing/DesktopPrinter.cs', 'scripts/smoothies/Print-BluetoothReceipt.ps1',
    'scripts/smoothies/Print-UsbReceipt.ps1', 'scripts/smoothies/Render-LummaReceipt.ps1',
    'scripts/smoothies/LummaReceiptRaster.cs', 'scripts/smoothies/LummaReceiptArtwork.png', 'scripts/staging/safety.mjs',
    'scripts/backups/restore-business.mjs', 'scripts/customer/lan.mjs', 'lib/business-backup-format.mjs', 'lib/smoothies-backup-assets.mjs', 'lib/business-backup-export.mjs',
    'config/smoothies-site.example.json', 'config/smoothies-reporting.example.json',
    ...['Install-Smoothies.ps1','Launch-Smoothies.ps1','install-local.mjs','prepare-local.mjs',
      'provision-supabase.mjs','provision-lan.mjs','New-LanCertificate.ps1','lan.mjs','site-plan.mjs','support-report.mjs','Publish-BackupCopy.ps1','export-backup.mjs','restore-local.mjs','restore-contract.mjs','database-contract.mjs','start-local.mjs','stop-local.mjs','auto-update.mjs',
      'backend-startup.mjs','Extract-Smoothies-Update.ps1','supabase']
      .map(name => `scripts/smoothies/${name}`)]);
  copy(source, runtimePath, ['BackendOwnership.psm1', 'SupportTransport.psm1', 'SmoothiesSupport.psm1', 'Report-SmoothiesSupport.ps1', 'Install-SmoothiesSupport.ps1', 'support-transport-origin.json'].map(name => `scripts/smoothies/${name}`));
  runtimeDependency('pg');
  runtimeDependency('@supabase/supabase-js');
  runtimeDependency('@homebridge/ciao', undefined, path.join(runtimePath, 'scripts/smoothies/node_modules'));
  cpSync(process.execPath, path.join(output, 'node.exe'));
  cpSync(nodeLicense, path.join(output, 'Node-LICENSE.txt'));
  copy(source, output, ['Instalar POS Smoothies.cmd']);
  cpSync(path.join(source, 'docs/smoothies-local.md'), path.join(output, 'Guia PC e iPad.md'));
  cpSync(path.join(source, 'docs/smoothies-lan.md'), path.join(output, 'smoothies-lan.md'));
  cpSync(path.join(source, 'config/smoothies-site.example.json'), path.join(output, 'smoothies-site.example.json'));
  cpSync(path.join(source, 'config/smoothies-reporting.example.json'), path.join(output, 'smoothies-reporting.example.json'));
  const policyFile = process.env.SMOOTHIES_UPDATE_POLICY_FILE || path.join(source, 'config/smoothies-update-policy.json');
  const publicKeyFile = process.env.SMOOTHIES_UPDATE_PUBLIC_KEY_FILE || path.join(source, 'config/smoothies-update-public-key.pem');
  assert.ok(existsSync(policyFile) && existsSync(publicKeyFile), 'Faltan la politica y la clave publica de actualizaciones.');
  const policy = JSON.parse(readFileSync(policyFile, 'utf8'));
  assert.ok(policy.protocol === 1 && policy.product === 'smoothies' && policy.publicKeyFile === 'update-public-key.pem');
  assert.equal(new URL(policy.manifestUrl).protocol, 'https:');
  cpSync(policyFile, path.join(output, 'update-policy.json'));
  cpSync(publicKeyFile, path.join(output, 'update-public-key.pem'));
  const build = readFileSync(path.join(runtimePath, '.next/BUILD_ID'), 'utf8').trim();
  const migrations = ['migrations', 'smoothies'].flatMap(folder => readdirSync(path.join(runtimePath, 'supabase', folder))
    .filter(file => file.endsWith('.sql')).map(file => [file, folder])).sort(([left], [right]) => left.localeCompare(right));
  function writeStableDatabaseFile(relativePath) {
    const file = path.join(runtimePath, 'supabase', relativePath);
    const content = canonicalDatabaseText(readFileSync(file, 'utf8'));
    writeFileSync(file, content, 'utf8');
    return content;
  }
  const databaseContract = packageDatabaseContract(writeStableDatabaseFile('schema.snapshot.json'),
    migrations.map(([file, folder]) => [file, writeStableDatabaseFile(path.join(folder, file))]));
  const id = createHash('sha256').update(`${build}\n${databaseContract}`).digest('hex').slice(0, 16);
  writeFileSync(path.join(output, 'release.json'), JSON.stringify({ version: 1, ...versionMetadata, build, id, databaseContract }));
  const files = [];
  function index(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) index(full);
      else {
        assert.ok(entry.isFile(), 'El paquete no admite enlaces.');
        files.push({ file: path.relative(output, full).replaceAll('\\', '/'),
          sha256: createHash('sha256').update(readFileSync(full)).digest('hex') });
      }
    }
  }
  index(output);
  files.sort((left, right) => left.file.localeCompare(right.file));
  writeFileSync(path.join(output, 'SHA256.json'), JSON.stringify(files));
  console.log(`POS Smoothies ${id}: ${output}`);
} finally { rmSync(stage, { recursive: true, force: true }); }
