import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bluetoothReceiptBytes, printConfig } from '../lib/windows-print-server';

const target = {
  queue: 'Lumma Café USB',
  port: 'USB001',
  driver: 'Generic / Text Only',
  deviceInstanceId: 'USBPRINT\\SYNTHETIC_POS58\\FIXTURE&0&1',
};
const env = {
  POS_PRINT_MODE: 'windows',
  POS_PRINT_DATA_DIR: tmpdir(),
  NEXT_PUBLIC_POS_PROFILE: 'smoothies',
  POS_PRINT_SMOOTHIES_ENABLED_AT: '2026-12-10T00:00:00Z',
};

test('an explicit wired receipt configuration validates the queue, driver and USB identity', () => {
  const usb = '\uFEFF' + JSON.stringify(target);
  const config = printConfig({ ...env, POS_PRINT_SMOOTHIES_USB: usb });
  assert.deepEqual(config.smoothiesUsb, target);
  assert.equal(config.queues.customer, target.queue);
  assert.equal(config.smoothiesReceiptPort, undefined);
  for (const invalid of ['', '{}', 'null', JSON.stringify({ ...target, port: 'COM4' }),
    JSON.stringify({ ...target, queue: '\\\\other-pc\\print' }),
    JSON.stringify({ ...target, deviceInstanceId: 'USBPRINT\\SYNTHETIC_POS58' })]) {
    assert.throws(() => printConfig({ ...env, POS_PRINT_SMOOTHIES_USB: invalid }), /impresora-usb/);
  }
  assert.throws(() => printConfig({ ...env, POS_PRINT_MODE: 'mock', POS_PRINT_SMOOTHIES_USB: usb }), /solamente/);
  assert.throws(() => printConfig({ ...env, NEXT_PUBLIC_POS_PROFILE: 'cafe', POS_PRINT_SMOOTHIES_USB: usb }), /solamente/);
  assert.throws(() => printConfig({ ...env, POS_PRINT_SMOOTHIES_RECEIPT_PORT: 'COM4',
    POS_PRINT_SMOOTHIES_USB: usb }), /solamente/);
  assert.equal(printConfig({ ...env, POS_PRINT_SMOOTHIES_RECEIPT_PORT: 'COM4' }).queues.customer, 'COM4');
  assert.equal(printConfig({ ...env, POS_PRINT_MODE: 'mock' }).smoothiesUsb, undefined);
});

test('the USB adapter starts Windows PowerShell with inbox modules even from a contaminated Node process',
  { skip: process.platform !== 'win32', timeout: 30_000 }, t => {
    const directory = mkdtempSync(path.join(tmpdir(), 'smoothies-usb-module-path-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const poison = path.join(directory, 'other-powershell-modules');
    const securityModule = path.join(poison, 'Microsoft.PowerShell.Security');
    mkdirSync(securityModule, { recursive: true });
    writeFileSync(path.join(securityModule, 'Microsoft.PowerShell.Security.psm1'),
      'function Get-AuthenticodeSignature { throw "Unexpected inherited module" }\nExport-ModuleMember Get-AuthenticodeSignature\n');

    const scripts = path.join(directory, 'scripts', 'smoothies');
    mkdirSync(scripts, { recursive: true });
    // Exercise the regular adapter spawn, but stop before the protocol can send PRINT.
    writeFileSync(path.join(scripts, 'Print-UsbReceipt.ps1'), String.raw`
$ErrorActionPreference = 'Stop'
$job = [Console]::ReadLine() | ConvertFrom-Json
if ($env:POS_TEST_USB_FIXTURE_TAG -cne 'only-a-fixture' -or $job.port -cne 'USB001' -or
    ($env:PSModulePath -split ';') -contains $env:POS_TEST_USB_POISON) {
    throw 'The USB child did not receive the isolated test environment'
}
$signature = Get-AuthenticodeSignature -LiteralPath (Join-Path ([Environment]::SystemDirectory) 'usbmon.dll')
if ($signature.Status -ne 'Valid' -or $signature.IsOSBinary -ne $true) {
    throw 'The Windows inbox signature check failed'
}
[Console]::WriteLine('{"state":"ready"}')
if ([Console]::ReadLine() -eq 'PRINT') { throw 'The preparation fixture must not print' }
`);
    const inboxModules = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/Modules');
    const inherited = [poison, inboxModules].join(path.delimiter);
    const envWithoutModulePath = { ...process.env };
    for (const key of Object.keys(envWithoutModulePath)) {
      if (key.toLowerCase() === 'psmodulepath') delete envWithoutModulePath[key];
    }
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const child = spawnSync(process.execPath, ['--import', loader, '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { printerAdapter } from ${JSON.stringify(new URL('../lib/windows-print-server.ts', import.meta.url).href)};
      const target = ${JSON.stringify(target)};
      const config = { mode: 'windows', directory: process.cwd(), queues: { customer: target.queue, barista: 'fixture' },
        baristaStock: null, smoothiesUsb: target };
      const job = { audience: 'customer', queue: target.queue, ticket: 'fixture' };
      const prepared = await printerAdapter(config).prepare(job, { title: 'Synthetic receipt', sections: [['fixture']], testOnly: true });
      try {
        assert.equal(process.env.PSModulePath, ${JSON.stringify(inherited)});
        console.log('inbox USB helper ready without printing');
      } finally { prepared.dispose(); }
    `], {
      cwd: directory,
      env: { ...envWithoutModulePath, PsMoDuLePaTh: inherited, POS_TEST_USB_FIXTURE_TAG: 'only-a-fixture',
        POS_TEST_USB_POISON: poison },
      encoding: 'utf8', windowsHide: true, timeout: 20_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'inbox USB helper ready without printing');
  });

const fixture = String.raw`
param([string]$HelperPath)
$ErrorActionPreference = 'Stop'
Microsoft.PowerShell.Utility\Add-Type -TypeDefinition @'
using System;
using System.IO;
public static class SmoothiesUsbSpool {
    private static void Record(string value) {
        File.AppendAllText(Environment.GetEnvironmentVariable("POS_TEST_USB_SPOOL_LOG"), value + "\n");
    }
    public static void RequireUsbPort(string device, string parent, int port) {
        Record("verified-port");
        if (Environment.GetEnvironmentVariable("POS_TEST_USB_SCENARIO") == "wrong-port")
            throw new InvalidOperationException("Synthetic USB monitor port mismatch");
    }
    public static void RequireLocalWritablePort(string port, string monitor) {
        Record("checked-dynamic-port");
        if (port != "USB001" || monitor != "Dynamic Print Monitor" ||
            Environment.GetEnvironmentVariable("POS_TEST_USB_SCENARIO") == "dynamic-redirected")
            throw new InvalidOperationException("Synthetic port was redirected");
    }
    public static void RequireRaw(string processor) { Record("checked-raw"); }
    public static IntPtr Open(string queue) { Record("opened"); return new IntPtr(1); }
    public static uint Submit(IntPtr handle, string title, byte[] bytes) {
        Record("submitted=" + BitConverter.ToString(bytes));
        return 42;
    }
    public static void Close(IntPtr handle) { Record("closed"); }
}
'@
function Add-Type([string]$TypeDefinition) {
    # Compile the real P/Invoke code on PS5.1, without replacing the fake
    # spooler or allowing the real code to access a printer.
    Microsoft.PowerShell.Utility\Add-Type -TypeDefinition ($TypeDefinition.Replace('class SmoothiesUsbSpool', 'class SmoothiesUsbSpoolCompiled'))
    foreach ($flags in @(1, 3)) {
        if (![SmoothiesUsbSpoolCompiled]::IsLocalWritablePortType($flags)) { throw 'Local write/read port rejected' }
    }
    foreach ($flags in @(0, 2, 4, 5, 7, 9, 11, 17)) {
        if ([SmoothiesUsbSpoolCompiled]::IsLocalWritablePortType($flags)) { throw 'Unsupported port type accepted' }
    }
}
function Get-CimInstance($Class) {
    [pscustomobject]@{ Name = $env:POS_TEST_USB_QUEUE; Local = $true; Network = $false; Shared = $false
        WorkOffline = $false; PortName = 'USB001'; DriverName = 'Generic / Text Only'; PrintProcessor = 'winprint'
        PNPDeviceID = $(if ($env:POS_TEST_USB_SCENARIO -eq 'wrong-port') { $env:POS_TEST_USB_INSTANCE }) }
}
$script:presentReads = 0
function Get-PnpDevice([switch]$PresentOnly) {
    $script:presentReads++
    if ($env:POS_TEST_USB_SCENARIO -eq 'swapped' -and $script:presentReads -gt 1) {
        [pscustomobject]@{ InstanceId = 'USBPRINT\SYNTHETIC_POS58\REPLACEMENT'; Status = 'OK' }
    } else {
        [pscustomobject]@{ InstanceId = $env:POS_TEST_USB_INSTANCE; Status = 'OK' }
    }
}
function Get-PnpDeviceProperty($InstanceId, $KeyName) { [pscustomobject]@{ Data = 'USB\VID_0001&PID_0002\FIXTURE' } }
function Get-PrinterPort($Name) {
    $monitor = 'USB Monitor'
    if ($env:POS_TEST_USB_SCENARIO -like 'dynamic*' -and
        ($env:POS_TEST_USB_SCENARIO -ne 'dynamic-swapped-monitor' -or $script:presentReads -eq 1)) {
        $monitor = 'Dynamic Print Monitor'
    }
    [pscustomobject]@{ Name = 'USB001'; PortMonitor = $monitor }
}
function Get-AuthenticodeSignature($LiteralPath) {
    if ($LiteralPath -cne (Join-Path ([Environment]::SystemDirectory) 'usbmon.dll')) { throw 'Unexpected monitor library path' }
    [pscustomobject]@{ Status = 'Valid'; IsOSBinary = ($env:POS_TEST_USB_SCENARIO -ne 'dynamic-non-os-signature') }
}
function Get-ItemProperty($LiteralPath, $Name) {
    if ($LiteralPath -ceq 'HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\Dynamic Print Monitor' -and $Name -ceq 'Driver') {
        [IO.File]::AppendAllText($env:POS_TEST_USB_SPOOL_LOG, ('checked-explicit-dynamic-library' + [char]10))
        return [pscustomobject]@{ Driver = 'vendor.dll' }
    }
    if ($LiteralPath -cne 'HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor' -or $Name -cne 'Driver') {
        throw 'Unexpected print monitor registration'
    }
    [IO.File]::AppendAllText($env:POS_TEST_USB_SPOOL_LOG, ('checked-dynamic-library' + [char]10))
    [pscustomobject]@{ Driver = $(if ($env:POS_TEST_USB_SCENARIO -eq 'dynamic-other-library') { 'vendor.dll' } else { 'usbmon.dll' }) }
}
function Test-Path($LiteralPath) {
    if ($LiteralPath -cne 'HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\Dynamic Print Monitor') {
        throw 'Unexpected check for a competing monitor'
    }
    return $env:POS_TEST_USB_SCENARIO -eq 'dynamic-conflicting-registration'
}
& $HelperPath
exit ([int]$LASTEXITCODE)
`;

test('USB helper keeps its physical and native print monitor checks at the PRINT fence',
  { skip: process.platform !== 'win32', timeout: 60_000 }, t => {
    const directory = mkdtempSync(path.join(tmpdir(), 'smoothies-usb-transport-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const wrapper = path.join(directory, 'fixture.ps1');
    writeFileSync(wrapper, fixture, 'utf8');
    const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const helper = fileURLToPath(new URL('../scripts/smoothies/Print-UsbReceipt.ps1', import.meta.url));
    const bytes = bluetoothReceiptBytes({ title: 'Lumma Fresh', sections: [['PRUEBA USB']] });
    const run = (scenario: string, dispatch = true) => {
      const log = path.join(directory, scenario + '.log');
      const processResult = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', wrapper, '-HelperPath', helper], {
        input: JSON.stringify({ ...target, title: 'Prueba', bytes: bytes.toString('base64') }) + '\n' + (dispatch ? 'PRINT\n' : ''),
        encoding: 'utf8', timeout: 6_000, windowsHide: true,
        env: { ...process.env, POS_TEST_USB_SPOOL_LOG: log, POS_TEST_USB_SCENARIO: scenario,
          POS_TEST_USB_QUEUE: target.queue, POS_TEST_USB_INSTANCE: target.deviceInstanceId },
      });
      assert.ifError(processResult.error);
      assert.equal(processResult.stderr, '');
      return { status: processResult.status, output: processResult.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)),
        trace: readFileSync(log, 'utf8').trim().split('\n') };
    };
    assert.deepEqual(run('wrong-port'), { status: 1, output: [{ state: 'error' }], trace: ['verified-port'] });
    assert.deepEqual(run('dry', false), { status: 1, output: [{ state: 'ready' }, { state: 'error' }],
      trace: ['verified-port', 'checked-raw', 'opened', 'closed'] });
    assert.deepEqual(run('swapped'), { status: 1, output: [{ state: 'ready' }, { state: 'error' }],
      trace: ['verified-port', 'checked-raw', 'opened', 'closed'] });
    const submitted = 'submitted=' + [...bytes].map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join('-');
    const success = { status: 0, output: [{ state: 'ready' }, { state: 'submitted', jobId: 42 }] };
    assert.deepEqual(run('normal'), { ...success,
      trace: ['verified-port', 'checked-raw', 'opened', 'verified-port', submitted, 'closed'] });
    const dynamicPort = ['verified-port', 'checked-dynamic-port', 'checked-dynamic-library'];
    assert.deepEqual(run('dynamic'), { ...success,
      trace: [...dynamicPort, 'checked-raw', 'opened', ...dynamicPort, submitted, 'closed'] });
    assert.deepEqual(run('dynamic-redirected'),
      { status: 1, output: [{ state: 'error' }], trace: ['verified-port', 'checked-dynamic-port'] });
    for (const scenario of ['dynamic-other-library', 'dynamic-non-os-signature']) {
      assert.deepEqual(run(scenario), { status: 1, output: [{ state: 'error' }], trace: dynamicPort });
    }
    assert.deepEqual(run('dynamic-conflicting-registration'), { status: 1, output: [{ state: 'error' }],
      trace: [...dynamicPort, 'checked-explicit-dynamic-library'] });
    assert.deepEqual(run('dynamic-swapped-monitor'), { status: 1, output: [{ state: 'ready' }, { state: 'error' }],
      trace: [...dynamicPort, 'checked-raw', 'opened', 'verified-port', 'closed'] });
  });
