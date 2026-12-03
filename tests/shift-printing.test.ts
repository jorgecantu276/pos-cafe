import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PrintJournal, type PrintAdapter } from '../lib/print-journal-server';
import { printRequestTarget } from '../lib/sale-printing';
import { handleShiftPrintRequest } from '../lib/shift-printing-server';
import { AccessError } from '../lib/user-management';
import { bluetoothReceiptBytes, type PrintConfig } from '../lib/windows-print-server';

const shiftId = randomUUID(), owner = randomUUID(), manager = randomUUID();
const report = {
  id: shiftId, cashier_id: owner, user_name: 'Daniela', opened_at: '2026-12-03T16:00:00.000Z',
  closed_at: '2026-12-03T17:00:00.000Z', starting_cash: 320, total_sales: 89.50,
  total_expenses: 9.50, expected_cash: 400, counted_cash: 400, difference: 0,
  expenses_detail: [{ desc: 'Vasos de prueba', amount: 9.50 }],
};

function client(actor: string | null, role = 'cashier', read = () => ({ data: report, error: null })) {
  const profile = { select: () => profile, eq: () => profile, abortSignal: () => profile,
    single: async () => ({ data: { role, is_active: true }, error: null }) };
  return {
    auth: { getUser: async () => ({ data: { user: actor ? { id: actor } : null }, error: null }) },
    from: (table: string) => { assert.equal(table, 'profiles'); return profile; },
    rpc: (name: string, args: { p_shift: string }) => {
      assert.equal(name, 'pos_closed_shift');
      assert.equal(args.p_shift, shiftId);
      return { abortSignal: async () => read() };
    },
  } as unknown as SupabaseClient;
}

function request(input: Record<string, unknown> = { shiftId }, origin = 'http://localhost') {
  return new Request('http://localhost/api/shift-printing', {
    method: 'POST', headers: { Origin: origin, 'X-Pos-Print': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

function fixture(adapter: PrintAdapter) {
  const directory = mkdtempSync(path.join(tmpdir(), 'pos-shift-print-'));
  const config: PrintConfig = { mode: 'windows', directory, queues: { customer: 'COM4', barista: 'unused' },
    smoothiesReceiptPort: 'COM4', baristaStock: null };
  const filename = path.join(directory, 'jobs.sqlite');
  const journal = new PrintJournal(filename, adapter);
  return { journal, config, filename, cleanup() { journal.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('saved Smoothies cut queues one Bluetooth copy across cashier/manager retries, using only the closed report', async () => {
  let copies = 0;
  const scratch = fixture({ async prepare(job, document) {
    assert.equal(job.orderId, `shift:${shiftId}`);
    assert.equal(job.queue, 'COM4');
    assert.equal(document.nonFiscal, true);
    const rows = document.sections[0];
    const styles = document.styles?.[0];
    const movements = rows.indexOf('MOVIMIENTOS DEL TURNO');
    const expense = rows.findIndex(row => row.includes('Vasos de prueba'));
    const reconciliation = rows.indexOf('ARQUEO DE EFECTIVO');
    const difference = rows.findIndex(row => row.startsWith('DIFERENCIA'));
    assert.ok(movements >= 0 && movements < expense && expense < reconciliation && reconciliation < difference);
    assert.match(rows.find(row => row.startsWith('Retiros / gastos')) ?? '', /-\$9\.50 MXN$/);
    assert.equal(styles?.[difference], 'receipt-total');
    assert.equal(rows[difference + 1], 'Caja cuadrada');
    const payload = bluetoothReceiptBytes(document).toString('ascii');
    for (const line of ['Lumma Fresh', 'CORTE DE CAJA (Z)', 'Daniela', '$89.50 MXN', 'Vasos de prueba', '$9.50 MXN'])
      assert.ok(payload.includes(line), line);
    assert.doesNotMatch(payload, /Cari.ito|\bUSD\b/i);
    return { async submit() { copies++; }, dispose() {} };
  } });
  try {
    const run = (who: SupabaseClient) => handleShiftPrintRequest(request(), who, scratch.journal, scratch.config, 'smoothies');
    const [cashier, admin] = await Promise.all([run(client(owner)), run(client(manager, 'admin'))]);
    assert.equal(cashier.expectedCopies, 1);
    assert.equal(admin.expectedCopies, 1);
    assert.equal((await run(client(owner))).jobs[0].state, 'submitted');
    assert.equal(copies, 1);
    assert.deepEqual(printRequestTarget(`shift:${shiftId}`), { url: '/api/shift-printing', body: { shiftId } });
  } finally { scratch.cleanup(); }
});

test('cuts refuse other staff, nonlocal requests, Café and input that attempts to supply report content', async () => {
  const scratch = fixture({ async prepare() { assert.fail('unauthorized request reached printer'); } });
  try {
    const deny = (req: Request, who: SupabaseClient, status: number, profile: 'smoothies' | 'cafe' = 'smoothies') =>
      assert.rejects(handleShiftPrintRequest(req, who, scratch.journal, scratch.config, profile),
        error => error instanceof AccessError && error.status === status);
    await deny(request(), client(null), 401);
    await deny(request(), client(randomUUID()), 403);
    await deny(request({ shiftId }, 'https://example.com'), client(owner), 403);
    await deny(request(), client(owner), 404, 'cafe');
    await deny(request({ shiftId, counted_cash: 123 }), client(owner), 400);
    await deny(request({ shiftId, audience: 'barista' }), client(owner), 400);
    assert.equal(scratch.journal.listAll().length, 0);
  } finally { scratch.cleanup(); }
});

test('cashier can retry a cut blocked before sending and cannot resend an uncertain cut', async () => {
  let attempts = 0;
  let submissions = 0;
  const scratch = fixture({ async prepare() {
    if (++attempts === 1) throw new Error('Impresora desconectada');
    return { async submit() { if (++submissions === 1) throw new Error('Falta acuse'); }, dispose() {} };
  } });
  try {
    const run = (input = { shiftId } as Record<string, unknown>, who = client(owner)) =>
      handleShiftPrintRequest(request(input), who, scratch.journal, scratch.config, 'smoothies');
    assert.equal((await run()).jobs[0].state, 'blocked');
    assert.equal((await run({ shiftId, audience: 'customer' })).jobs[0].state, 'uncertain');
    assert.equal((await run()).jobs[0].state, 'uncertain');
    assert.equal(submissions, 1);
    const review = { shiftId, audience: 'customer', action: 'replace_missing',
      requestId: randomUUID(), reason: 'Revisé la impresora y la copia no salió.', confirmed: true };
    await assert.rejects(run(review), error => error instanceof AccessError && error.status === 403);
    assert.equal((await run(review, client(manager, 'admin'))).jobs[0].state, 'submitted');
    assert.equal((await run(review, client(manager, 'admin'))).jobs[0].state, 'submitted');
    assert.equal(submissions, 2);
    assert.equal(scratch.journal.recoveryHistory().length, 1);
  } finally { scratch.cleanup(); }
});

test('an explicit cut reprint waits for the original, marks the new copy and preserves its retry identity', async () => {
  let printerReady = false;
  const printed: { orderId: string; body: string }[] = [];
  const scratch = fixture({ async prepare(job, document) {
    if (!printerReady) throw new Error('Impresora desconectada');
    const body = bluetoothReceiptBytes(document).toString('ascii');
    return { async submit() { printed.push({ orderId: job.orderId, body }); }, dispose() {} };
  } });
  try {
    const run = (input: Record<string, unknown>) =>
      handleShiftPrintRequest(request(input), client(owner), scratch.journal, scratch.config, 'smoothies');
    const firstCopy = { shiftId, copyId: randomUUID() };
    assert.equal((await run({ shiftId })).jobs[0].state, 'blocked');
    await assert.rejects(run(firstCopy), error => error instanceof AccessError && error.status === 409);
    assert.equal(scratch.journal.listAll().length, 1);
    printerReady = true;
    assert.equal((await run({ shiftId, audience: 'customer' })).jobs[0].state, 'submitted');
    const copy = await run(firstCopy);
    const copyOrderId = `shift-copy:${shiftId}:${firstCopy.copyId}`;
    assert.equal(copy.jobs[0].orderId, copyOrderId);
    assert.deepEqual(printRequestTarget(copyOrderId), { url: '/api/shift-printing', body: firstCopy });
    assert.equal((await run({ ...firstCopy, audience: 'customer' })).jobs[0].attempts, 1);
    assert.equal(printed.length, 2);
    assert.doesNotMatch(printed[0].body, /REIMPRESION/);
    assert.match(printed[1].body, /REIMPRESION/);
  } finally { scratch.cleanup(); }
});

test('an older cut with no local print record can receive a marked copy, with competing sends excluded', async () => {
  let start!: () => void;
  let finish!: () => void;
  const running = new Promise<void>(resolve => { start = resolve; });
  const sent = new Promise<void>(resolve => { finish = resolve; });
  const scratch = fixture({ async prepare() {
    return { async submit() { start(); await sent; }, dispose() {} };
  } });
  const concurrent = new PrintJournal(scratch.filename, { async prepare() { assert.fail('competing copy reached printer'); } });
  const body = { shiftId, copyId: randomUUID() };
  const first = handleShiftPrintRequest(request(body), client(manager, 'admin'), scratch.journal, scratch.config, 'smoothies');
  try {
    await Promise.race([running, first]);
    for (const competing of [{ shiftId }, { shiftId, copyId: randomUUID() }])
      await assert.rejects(handleShiftPrintRequest(request(competing), client(owner), concurrent, scratch.config, 'smoothies'),
        error => error instanceof AccessError && error.status === 409);
    finish();
    assert.equal((await first).jobs[0].state, 'submitted');
    assert.equal(concurrent.listAll().length, 1);
  } finally { finish(); await first.catch(() => {}); concurrent.close(); scratch.cleanup(); }
});
