import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { JSDOM } from 'jsdom';
import type { SavedOrder } from '../lib/checkout';
import { canReprintCustomerReceipt, customerSaleDocument, printRequestTarget, saleDocuments, type SalePrintDocument } from '../lib/sale-printing';
import { selectPosProfile } from '../lib/pos-profile';
import { printStyles } from '../lib/printing';
import { PrintJournal, receiptPrintGroup } from '../lib/print-journal-server';
import { handleReceiptCopyRequest, handleReceiptRequest, storedCustomerReceipt } from '../lib/receipt-reprint-server';
import { dispatchHistoricalReceipt, renderReceiptReprint } from '../lib/receipt-reprint';

const issuer = { legalName: 'EMISOR FICTICIO', rfc: 'AAA010101AAA', taxRegime: '601 - General de Ley Personas Morales',
  establishmentAddress: 'Domicilio ficticio', postalCode: '87380', city: 'Matamoros' };
const order: SavedOrder = { id: randomUUID(), ticket_number: 1234, status: 'completed', total: 80, customer_name: 'Ana & José',
  order_type: 'Para Llevar', order_note: 'Entregar juntos <script>unsafe</script>', created_at: '2026-10-30T17:00:00Z',
  payment_method: 'efectivo', tender_mxn: 100, tender_usd: 0, exchange_rate: 20, change_mxn: 20,
  items: [{ id: 'line', quantity: 1, product: { id: 'coffee', name: 'Café', price: 80, category: '',
    displayExtras: [{ name: 'Avena', price: 15 }], note: 'Sin hielo' } }] };

function fixture() {
  const state = { auth: true, active: true, role: 'cashier', owner: 'cashier', status: 'completed', snapshot: order as SavedOrder | null };
  const filters: unknown[] = [];
  const client = { auth: { getUser: async () => ({ data: { user: state.auth ? { id: 'cashier' } : null }, error: null }) },
    from(table: string) {
      const query = { select: () => query, eq: (key: string, value: string) => { filters.push([key, value]); return query; },
        order: () => query, limit: () => query, abortSignal: () => query, single: async () => ({ error: null,
          data: table === 'profiles' ? { role: state.role, is_active: state.active } : {
            id: order.id, ticket_number: 1234, cashier_id: state.owner, status: state.status, receipt_snapshot: state.snapshot,
            total: 80, created_at: order.created_at, payment_method: 'efectivo', tender_mxn: null, tender_usd: null, exchange_rate: null, change_mxn: null,
            order_items: [{ product_id: 'coffee', quantity: 1, unit_price: 80, total_price: 80, notes: 'Sin hielo · Avena', product_snapshot: { name: 'Café histórico' } }],
          } }) }; return query;
    }, rpc() { assert.fail('Reprints must not mutate business data'); } } as unknown as SupabaseClient;
  return { state, filters, client };
}
const request = (query = `orderId=${order.id}`) => new Request(`http://127.0.0.1:3000/api/receipts?${query}`);

test('reprint preserves the original saved document after issuer changes and adds only escaped reprint/cancellation context', async () => {
  const f = fixture(), original = saleDocuments(order, { issuer }).customer;
  // An older stored receipt still has the issuer name that newer templates omit.
  const issuerIndex=original.sections[0].findIndex(line=>line.startsWith('RFC:'));
  original.sections[0].splice(issuerIndex,0,issuer.legalName);original.styles![0].splice(issuerIndex,0,'issuer');
  const unchanged = JSON.stringify(original);
  f.state.status = 'cancelled';
  const result = await handleReceiptRequest(request(), f.client, { stored: (owner, id) => {
    assert.equal(owner, 'cashier'); assert.equal(id, order.id); return original;
  }, issuer: () => { assert.fail('Original issuer must not be replaced'); } });
  assert.equal(result.source, 'stored'); assert.equal(JSON.stringify(result.document), unchanged);
  const dom = new JSDOM(renderReceiptReprint(result.document, result.status, result.source));
  try {
    const text = dom.window.document.body.textContent!;
    for (const value of [issuer.legalName, issuer.rfc, issuer.establishmentAddress, order.customer_name, order.order_note, 'Avena', 'Sin hielo', 'Recibido MXN: $100.00', 'Cambio: $20.00', 'REIMPRESIÓN', 'VENTA CANCELADA']) assert.ok(text.includes(value), value);
    assert.equal(dom.window.document.querySelector('script'), null);
    assert.equal(dom.window.document.querySelector('svg[aria-label="QR de Instagram"]')?.getAttribute('viewBox'),'0 0 37 37');
    assert.equal(dom.window.document.querySelector('image')?.getAttribute('href'),'/receipt-branding/carinito-logo-v1.jpg');
    assert.match(text,/MENÚ E INSTAGRAM[\s\S]*Para el postre y una sonrisa,/);
    assert.equal(result.document.receiptBranding?.qrUrl,'https://www.instagram.com/_carinitomio/');
    assert.equal(JSON.stringify(original), unchanged);
  } finally { dom.window.close(); }
});

test('a missing local original rebuilds from immutable sale snapshot; legacy missing values are explicit', async () => {
  const f = fixture(), options = { stored: () => undefined, issuer: () => issuer };
  const fresh = await handleReceiptRequest(request(), f.client, options);
  assert.equal(fresh.source, 'snapshot'); assert.deepEqual(fresh.document, saleDocuments(order, { issuer }).customer);
  f.state.snapshot = null;
  const legacy = await handleReceiptRequest(request(), f.client, options);
  assert.equal(legacy.source, 'legacy'); const text = legacy.document.sections.flat().join('\n');
  assert.match(text, /Sin hielo · Avena/); assert.match(text, /Cambio: no registrado/); assert.match(text, /Recibido MXN: no registrado/);
  assert.doesNotMatch(text, /Cambio: \$0\.00/);
  await assert.rejects(handleReceiptRequest(request(), f.client, { stored: () => undefined, issuer: () => undefined }), /datos fiscales/);
});

test('Lumma Fresh reprints use the frozen nonfiscal ticket in 58 mm and preserve MXN amounts', async () => {
  const f = fixture(), profile = selectPosProfile('smoothies');
  const original = customerSaleDocument({ ...order, tender_mxn: 0, tender_usd: 5 }, {}, profile);
  const unchanged = JSON.stringify(original);
  f.state.status = 'cancelled';
  const result = await handleReceiptRequest(request(), f.client, {
    profile, stored: () => original, issuer: () => assert.fail('The nonfiscal copy must not query an issuer'),
  });
  assert.equal(result.source, 'stored');
  assert.equal(JSON.stringify(result.document), unchanged);
  assert.equal(canReprintCustomerReceipt(result.document, 'smoothies'), true);
  assert.equal(canReprintCustomerReceipt(result.document, 'cafe'), false);
  assert.match(printStyles('receipt-58mm'), /width: 58mm/);
  const dom = new JSDOM(renderReceiptReprint(result.document, result.status, result.source));
  try {
    const text = dom.window.document.body.textContent!;
    assert.match(text, /REIMPRESIÓN[\s\S]*VENTA CANCELADA[\s\S]*Lumma Fresh/);
    assert.match(text, /Recibido \$100\.00 MXN[\s\S]*Cambio\$20\.00 MXN/);
    assert.match(text, /Prol\. 1 154, Aurora,/);
    assert.doesNotMatch(text, /USD|RFC|Instagram|datos fiscales/);
    assert.equal(dom.window.document.querySelector('script, img, svg'), null);
    assert.equal(JSON.stringify(original), unchanged);
  } finally { dom.window.close(); }
});

test('Smoothies retains older nonfiscal copies and rebuilds missing copies without fiscal data', async () => {
  const f = fixture(), profile = selectPosProfile('smoothies');
  const older = { title: 'Ticket #1234 CLIENTE', sections: [['POS SMOOTHIES', 'Recibido USD: $5.00']], nonFiscal: true };
  const issuerUnavailable = () => assert.fail('No fiscal lookup for Smoothies');
  const stored = await handleReceiptRequest(request(), f.client, { profile, issuer: issuerUnavailable, stored: () => older });
  assert.equal(stored.source, 'stored');
  assert.deepEqual(stored.document, older);
  const options = { profile, issuer: issuerUnavailable, stored: () => ({ ...older, testOnly: true }) };
  const rebuilt = await handleReceiptRequest(request(), f.client, options);
  assert.equal(rebuilt.source, 'snapshot');
  assert.deepEqual(rebuilt.document, customerSaleDocument(order, {}, profile));
  assert.doesNotMatch(renderReceiptReprint(rebuilt.document, rebuilt.status, rebuilt.source), /datos fiscales/);
  f.state.snapshot = null;
  const legacy = await handleReceiptRequest(request(), f.client, options);
  assert.equal(legacy.source, 'legacy');
  assert.match(legacy.document.sections.flat().join('\n'), /Recibido no registrado\nCambio: no registrado/);
});


test('reprints enforce caller, active role, own-sale boundary, valid selector and pending-sale rejection', async () => {
  const f = fixture(), options = { stored: () => saleDocuments(order, { issuer }).customer };
  f.state.auth = false; await assert.rejects(handleReceiptRequest(request(), f.client, options), /Inicia sesión/);
  f.state.auth = true; f.state.active = false; await assert.rejects(handleReceiptRequest(request(), f.client, options), /Sin acceso/);
  f.state.active = true; f.state.owner = 'other'; await assert.rejects(handleReceiptRequest(request(), f.client, options), /Sin acceso/);
  assert.ok(f.filters.some(v => JSON.stringify(v) === JSON.stringify(['cashier_id', 'cashier'])));
  f.state.role = 'admin'; assert.equal((await handleReceiptRequest(request(), f.client, options)).source, 'stored');
  f.state.status = 'pending'; await assert.rejects(handleReceiptRequest(request(), f.client, options), /pendiente/);
  for (const query of ['orderId=bad', 'ticketNumber=0', 'ticketNumber=12x', `orderId=${order.id}&ticketNumber=1234`, 'issuer=injected'])
    await assert.rejects(handleReceiptRequest(request(query), f.client, options), /Folio inválido/);
});

test('saved receipt lookup is owner-scoped, read-only and preserves the print journal after reopening', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pos-reprint-'));
  const keys = ['POS_PRINT_MODE', 'POS_PRINT_DATA_DIR'], previous = keys.map(key => process.env[key]);
  process.env.POS_PRINT_MODE = 'mock'; process.env.POS_PRINT_DATA_DIR = directory;
  try {
    const adapter = { async prepare() { assert.fail('Read-only lookup must not submit'); } };
    const file = path.join(directory, 'mock-jobs.sqlite');
    const journal = new PrintJournal(file, adapter); journal.ensure('cashier', order, { customer: 'USB', barista: 'BT' }, { issuer }); journal.close();
    assert.deepEqual(storedCustomerReceipt('cashier', order.id), saleDocuments(order, { issuer }).customer);
    assert.equal(storedCustomerReceipt('other', order.id), undefined);
    const reopened = new PrintJournal(file, adapter);
    try { assert.ok(reopened.get('cashier', order.id).every(job => job.state === 'queued' && job.attempts === 0)); }
    finally { reopened.close(); }
  } finally {
    for (const [i, key] of keys.entries()) { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a Smoothies receipt copy uses the PC printer journal and retries only its own identity', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pos-reprint-'));
  const f = fixture(), profile = selectPosProfile('smoothies');
  const original = customerSaleDocument({ ...order, tender_mxn: 0, tender_usd: 5 }, {}, profile);
  const unchanged = structuredClone(original);
  const submitted: SalePrintDocument[] = [];
  let printerOffline = false;
  let loseAcknowledgment = false;
  const journal = new PrintJournal(path.join(directory, 'mock-jobs.sqlite'), { async prepare(_job, document) {
    if (printerOffline) throw new Error('Impresora desconectada');
    return { async submit() {
      submitted.push(document);
      if (loseAcknowledgment) throw new Error('Lost acknowledgment');
    }, dispose() {} };
  } });
  const config = { mode: 'mock' as const, directory, queues: { customer: 'COM4', barista: 'BT' }, baristaStock: null };
  const options = { profile, stored: () => original };
  const send = (input: Record<string, unknown>, origin = 'http://127.0.0.1:3000') => handleReceiptCopyRequest(new Request(
    'http://127.0.0.1:3000/api/receipts', {
      method: 'POST', headers: { 'X-Pos-Print': '1', 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ orderId: order.id, ...input }),
    }), f.client, journal, config, options);
  try {
    journal.ensure('cashier', order, config.queues, {}, 'customer');
    const copyId = randomUUID();
    await assert.rejects(send({ copyId }, 'https://example.test'), /dirección configurada/);
    await assert.rejects(send({ copyId }), /impresión pendiente/);
    await journal.dispatch('cashier', order.id);
    submitted.length = 0;
    const sent = await send({ copyId });
    assert.equal(sent.jobs[0].state, 'submitted');
    assert.equal(sent.jobs[0].queue, 'COM4');
    assert.deepEqual(printRequestTarget(sent.jobs[0].orderId), { url: '/api/receipts', body: { orderId: order.id, copyId } });
    assert.equal((await send({ copyId, audience: 'customer' })).jobs[0].attempts, 1);
    assert.equal(submitted.length, 1);
    assert.match(submitted[0].sections.flat().join('\n'), /REIMPRESIÓN[\s\S]*Recibido \$100\.00 MXN/);
    assert.deepEqual(original, unchanged);
    assert.equal(journal.get('cashier', order.id)[0].state, 'submitted');
    const blockedCopyId = randomUUID();
    printerOffline = true;
    const blocked = await send({ copyId: blockedCopyId });
    assert.equal(blocked.jobs[0].state, 'blocked');
    printerOffline = false;
    f.state.status = 'cancelled';
    const retired = await send({ copyId: blockedCopyId });
    assert.equal(retired.jobs[0].state, 'cancelled');
    assert.equal(retired.jobs[0].attempts, blocked.jobs[0].attempts);
    assert.equal((await send({ copyId })).jobs[0].state, 'submitted');
    assert.equal(submitted.length, 1);
    loseAcknowledgment = true;
    const uncertainCopyId = randomUUID();
    assert.equal((await send({ copyId: uncertainCopyId })).jobs[0].state, 'uncertain');
    await assert.rejects(send({ copyId: randomUUID() }), /impresión pendiente/);
    assert.throws(() => journal.authorizeRecovery({ requestId: randomUUID(), actor: 'manager', owner: 'cashier',
      orderId: order.id, audience: 'customer', action: 'replace_missing', reason: 'El ticket original no salió.' },
    receiptPrintGroup(order.id)), /impresión pendiente/);
    assert.match(submitted[1].sections[0].join('\n'), /VENTA CANCELADA/);
    assert.equal((await send({ copyId: uncertainCopyId })).jobs[0].state, 'uncertain');
    assert.equal(submitted.length, 2);
    const review = { copyId: uncertainCopyId, requestId: randomUUID(), action: 'confirm_printed', audience: 'customer',
      reason: 'La copia salió en papel.', confirmed: true };
    await assert.rejects(send(review), /responsable/);
    f.state.role = 'admin';
    assert.equal((await send(review)).jobs[0].state, 'submitted');
    assert.equal(submitted.length, 2);
  } finally { journal.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the iPad reuses the same explicit copy after losing a response even when the latest folio changes', async () => {
  const dom = new JSDOM('', { url: 'https://192.168.0.4:3443/' });
  const globals = ['window', 'navigator', 'fetch'] as const;
  const originals = globals.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  const requests: { orderId: string; copyId: string }[] = [];
  let latest = order.id;
  let originalReadCount = 0;
  const fetchFixture = async (_url: string, options?: RequestInit) => {
    if (options?.method !== 'POST') {
      originalReadCount++;
      return Response.json({ orderId: latest });
    }
    const body = JSON.parse(String(options.body));
    requests.push(body);
    if (requests.length === 1) throw new Error('Respuesta perdida');
    return Response.json({ mode: 'mock', jobs: [{ orderId: `receipt-copy:${body.orderId}:${body.copyId}`, state: 'submitted' }] });
  };
  const lockFixture = { locks: { async request(_key: string, _options: unknown, run: (lock: object) => Promise<unknown>) {
    return run({});
  } } };
  [dom.window, lockFixture, fetchFixture].forEach((value, index) =>
    Object.defineProperty(globalThis, globals[index], { value, configurable: true, writable: true }));
  try {
    await assert.rejects(dispatchHistoricalReceipt(), /Respuesta perdida/);
    latest = randomUUID();
    assert.equal(await dispatchHistoricalReceipt(), 'Copia registrada en impresión de prueba.');
    assert.deepEqual(requests[1], requests[0]);
    assert.equal(originalReadCount, 1);
    await dispatchHistoricalReceipt();
    assert.equal(originalReadCount, 2);
    assert.equal(requests[2].orderId, latest);
    assert.notEqual(requests[2].copyId, requests[0].copyId);
  } finally {
    globals.forEach((name, index) => {
      const original = originals[index];
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    dom.window.close();
  }
});
