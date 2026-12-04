import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const backendStartupMs = 165_000;
export const smoothiesAppLaunchMs = backendStartupMs + 25_000;

function docker(args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-4096); });
    child.once('error', reject);
    child.once('close', code => resolve({ ok: code === 0, output: output.trim() }));
  });
}

export async function ensureSmoothiesBackend({
  ready, composeFile, run = docker, platform = process.platform, now = () => performance.now(),
  pause = milliseconds => sleep(milliseconds), timeout = backendStartupMs,
}) {
  const deadline = now() + timeout;
  const remaining = max => Math.max(0, Math.min(max, Math.floor(deadline - now())));
  const backendReady = async () => {
    const limit = remaining(2500);
    return limit > 0 && await ready(limit);
  };
  const command = async (args, max) => {
    const limit = remaining(max);
    if (limit === 0) return null;
    try { return await run(args, limit); }
    catch (error) {
      if (error?.code === 'ENOENT') throw new Error('No se encontró Docker Desktop en esta cuenta de Windows.');
      throw error;
    }
  };
  if (await backendReady()) return;
  assert.ok(composeFile && path.isAbsolute(composeFile) && !/^(?:\\\\|\/\/)/.test(composeFile)
    && (await stat(composeFile)).isFile(), 'Indica una ruta local absoluta al archivo Compose de Smoothies.');

  let desktopRequested = false;
  let composeStarted = false;
  let phase = 'engine';
  while (remaining(timeout) > 0) {
    if (!composeStarted) {
      const engine = await command(['info', '--format', '{{.OSType}}'], 5000);
      if (engine?.ok) {
        assert.equal(engine.output, 'linux', 'Activa el motor Linux (WSL 2) de Docker Desktop para abrir Smoothies.');
        phase = 'compose';
        const compose = await command(['compose', '--project-name', 'pos-smoothies', '-f', composeFile, 'start'], 30_000);
        composeStarted = compose?.ok === true;
      } else if (!desktopRequested && platform === 'win32') {
        desktopRequested = true;
        // An already-starting Desktop can return nonzero before the engine is live.
        await command(['desktop', 'start', '--detach'], 15_000);
      }
    }
    if (await backendReady()) return;
    const delay = remaining(750);
    if (delay > 0) await pause(delay);
  }
  if (composeStarted) throw new Error('La base local de Smoothies arrancó, pero Auth o el catálogo no respondieron.');
  if (phase === 'compose') throw new Error('Docker inició, pero no se pudo reanudar el proyecto instalado pos-smoothies.');
  throw new Error('El motor Linux de Docker Desktop no respondió. Abre Docker Desktop en la cuenta de caja y vuelve a abrir el POS.');
}
