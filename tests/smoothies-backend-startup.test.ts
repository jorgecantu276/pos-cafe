import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureSmoothiesBackend, smoothiesAppLaunchMs } from '../scripts/smoothies/backend-startup.mjs';

const success = { ok: true, output: '' };
const failure = { ok: false, output: '' };
const linux = { ok: true, output: 'linux' };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'smoothies-startup-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const composeFile = path.join(dir, 'compose.yml');
  await writeFile(composeFile, 'services: {}');
  let time = 0;
  const advance = (milliseconds: number) => { time += milliseconds; };
  return { composeFile, platform: 'win32' as const, now: () => time, pause: async (milliseconds: number) => advance(milliseconds), advance };
}

test('already healthy Smoothies opens without a Compose file or Docker command', async () => {
  await ensureSmoothiesBackend({
    ready: async (timeout: number) => {
      assert.equal(timeout, 2500);
      return true;
    },
    composeFile: undefined,
    run: async () => { throw new Error('Healthy startup does not use the Docker CLI'); },
  });
});

test('Windows sign-in tolerates a starting Docker Desktop and transient Compose error before Auth and REST become ready', async t => {
  const state = await fixture(t);
  const calls: string[][] = [];
  const engineSequence = [failure, failure, linux, linux];
  const composeSequence = [failure, success];
  let readyAfter = Infinity;
  await ensureSmoothiesBackend({
    ...state,
    ready: async () => state.now() >= readyAfter,
    run: async (args: string[], limit: number) => {
      assert.ok(limit > 0);
      state.advance(200);
      calls.push(args);
      switch (args[0]) {
        case 'info': return engineSequence.shift() ?? assert.fail('Unexpected extra engine check');
        case 'desktop': return failure;
        case 'compose': {
          const outcome = composeSequence.shift() ?? assert.fail('Unexpected extra Compose start');
          if (outcome.ok) readyAfter = state.now() + 1000;
          return outcome;
        }
        default: return assert.fail('Unexpected Docker operation');
      }
    },
  });
  const info = ['info', '--format', '{{.OSType}}'];
  const start = ['compose', '--project-name', 'pos-smoothies', '-f', state.composeFile, 'start'];
  assert.deepEqual(calls, [info, ['desktop', 'start', '--detach'], info, info, start, info, start]);
  assert.ok(state.now() >= readyAfter);
});

test('an unavailable engine shares one deadline with the HTTP probe and Docker Desktop start', async t => {
  const state = await fixture(t);
  const calls: { operation: string; limit: number }[] = [];
  const timeout = 7000;
  await assert.rejects(ensureSmoothiesBackend({
    ...state,
    timeout,
    ready: async (limit: number) => {
      assert.ok(limit > 0 && limit <= timeout - state.now());
      state.advance(limit);
      return false;
    },
    run: async (args: string[], limit: number) => {
      assert.ok(limit > 0 && limit <= timeout - state.now());
      calls.push({ operation: args[0], limit });
      state.advance(args[0] === 'info' ? 500 : limit);
      return failure;
    },
  }), /El motor Linux de Docker Desktop no respondió/);
  assert.deepEqual(calls, [{ operation: 'info', limit: 4500 }, { operation: 'desktop', limit: 4000 }]);
  assert.equal(state.now(), timeout);
});

test('a ready Compose call does not cause another start when Auth or REST remains unavailable', async t => {
  const state = await fixture(t);
  const calls: string[] = [];
  await assert.rejects(ensureSmoothiesBackend({
    ...state,
    timeout: 2500,
    ready: async () => false,
    run: async (args: string[]) => {
      calls.push(args[0]);
      return args[0] === 'info' ? linux : success;
    },
  }), /Auth o el catálogo no respondieron/);
  assert.deepEqual(calls, ['info', 'compose']);
  assert.equal(state.now(), 2500);
});

test('wrong engine and absent CLI fail without resuming an unrelated backend', async t => {
  const state = await fixture(t);
  const ready = async () => false;
  await assert.rejects(ensureSmoothiesBackend({
    ...state,
    ready,
    run: async (args: string[]) => {
      assert.equal(args[0], 'info');
      return { ok: true, output: 'windows' };
    },
  }), /Activa el motor Linux/);
  await assert.rejects(ensureSmoothiesBackend({
    ...state,
    ready,
    run: async (args: string[]) => {
      assert.equal(args[0], 'info');
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  }), /No se encontró Docker Desktop/);
});

test('the new active supervisor deadline fits inside the existing Windows shortcut budget', async () => {
  const launcher = await readFile(new URL('../scripts/smoothies/Launch-Smoothies.ps1', import.meta.url), 'utf8');
  const seconds = Number(launcher.match(/UtcNow.AddSeconds\((\d+)\)/)?.[1]);
  assert.ok(smoothiesAppLaunchMs > 165_000 && smoothiesAppLaunchMs < seconds * 1000);
});
