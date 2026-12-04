import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SavedOrder } from '../lib/checkout';
import { lummaRasterInput, renderLummaReceipt } from '../lib/lumma-receipt-raster';
import { PrintJournal } from '../lib/print-journal-server';
import { customerSaleDocument, type SalePrintDocument } from '../lib/sale-printing';
import { handleShiftPrintRequest } from '../lib/shift-printing-server';
import { bluetoothReceiptBytes, printerAdapter, type PrintConfig } from '../lib/windows-print-server';

const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const profile = { id: 'smoothies', title: 'POS Smoothies', ticketPrefix: 'Ticket' };
const queues = { customer: 'Fixture Receipt', barista: 'unused' };
const baseline: SavedOrder = {
  id: randomUUID(), ticket_number: 1, status: 'completed', total: 167, customer_name: 'Invitado', order_type: 'Para llevar', order_note: '',
  created_at: '2026-12-03T21:15:00.000Z', payment_method: 'efectivo', tender_mxn: 0, tender_usd: 10, exchange_rate: 18, change_mxn: 13,
  items: [{ id: 'fixture', quantity: 1, product: { id: 'smoothie', name: 'Smoothie de Plátano 16 oz', category: 'Smoothies', price: 167,
    basePrice: 110, displayExtras: [{ name: 'Leche de almendras', price: 22 }, { name: 'Proteína de chocolate', price: 35 }] } }],
};

function decodedRows(payload: Buffer | null) {
  assert.ok(payload, 'standard receipt must choose the graphic path');
  assert.deepEqual([...payload.subarray(0, 2)], [0x1b, 0x40]);
  let offset = 2;
  const rows: Buffer[] = [];
  while (offset + 8 < payload.length) {
    assert.equal(payload.readUInt32BE(offset), 0x1d763000);
    assert.equal(payload.readUInt16LE(offset + 4), 48);
    const height = payload.readUInt16LE(offset + 6);
    assert.ok(height > 0 && height <= 96);
    offset += 8;
    for (let row = 0; row < height; row++) {
      const marginChecked = payload.subarray(offset, offset + 48);
      assert.equal(marginChecked[0] | marginChecked[1] | marginChecked[46] | marginChecked[47], 0);
      rows.push(marginChecked);
      offset += 48;
    }
  }
  assert.deepEqual([...payload.subarray(offset)], [10, 10, 10, 10, 10]);
  return rows;
}

test('sale graph is bound to saved rows and keeps replacement headings or legacy bytes', () => {
  const source = customerSaleDocument(baseline, { testOnly: true }, profile);
  const parsed = lummaRasterInput(source);
  assert.equal(parsed.testOnly, true);
  assert.equal(parsed.kind, 'sale');
  assert.ok(!parsed.rows.some(row => row.text.includes('NO ES UNA VENTA')));
  assert.deepEqual(parsed.rows.find(row => row.style === 'receipt-total'), { style: 'receipt-total', text: 'TOTAL', amount: '$167.00 MXN' });
  assert.deepEqual(parsed.rows.find(row => row.text === 'Cambio'), { style: 'heading', text: 'Cambio', amount: '$13.00 MXN' });
  assert.equal(parsed.rows[3].text, 'Folio 0001 · 03/12/2026');
  assert.deepEqual(parsed.rows.find(row => row.text === 'Recibido'), { style: 'mono', text: 'Recibido', amount: '$180.00 MXN' });
  const reprint: SalePrintDocument = { ...source, sections: [['REIMPRESIÓN', 'VENTA CANCELADA'], ...source.sections],
    styles: [['receipt-heading', 'receipt-heading'], ...source.styles!] };
  assert.deepEqual(lummaRasterInput(reprint).headings, ['REIMPRESIÓN', 'VENTA CANCELADA']);
  const older = { ...source };
  delete older.receiptGraphic;
  assert.deepEqual(bluetoothReceiptBytes(source), bluetoothReceiptBytes(older));
  const mismatched = structuredClone(source);
  mismatched.receiptGraphic!.amounts[0].amount = '$99.00';
  assert.throws(() => lummaRasterInput(mismatched), /diseño del ticket/);
});

test('Windows renderer draws original hierarchy, Spanish accents, test footer and wraps long real values',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
    const standard = customerSaleDocument(baseline, {}, profile);
    const diagnostic = customerSaleDocument(baseline, { testOnly: true }, profile);
    const plain = structuredClone(baseline);
    plain.items[0].product.name = 'Smoothie de Platano 16 oz';
    const long = structuredClone(baseline);
    const product = long.items[0].product;
    product.name = 'Smoothie de Plátano con chocolate y mantequilla de almendras, vaso grande con fruta y sin hielo';
    product.displayExtras![1].name = 'Proteína chocolate de almendras sin azúcar con suplemento adicional';
    product.displayExtras![1].price = 345678.99;
    product.price = 345810.99;
    long.total = 345810.99;
    long.tender_usd = 20000;
    long.change_mxn = 14189.01;
    const [standardRows, diagnosticRows, plainRows, longRows] = await Promise.all([
      standard, diagnostic, customerSaleDocument(plain, {}, profile), customerSaleDocument(long, {}, profile),
    ].map(document => renderLummaReceipt(powershell, document).then(decodedRows)));
    assert.equal(standardRows.findIndex(row => row.some(byte => byte)), 63);
    assert.equal(standardRows.length, 782);
    assert.deepEqual(diagnosticRows.slice(0, 736), standardRows.slice(0, 736));
    assert.notDeepEqual(diagnosticRows.slice(736), standardRows.slice(736));
    assert.notDeepEqual(standardRows.slice(277, 302), plainRows.slice(277, 302));
    assert.ok(longRows.length > standardRows.length + 20);
  });

test('Windows raster draws the same saved cut that enters the print journal', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const owner = randomUUID(), shiftId = randomUUID();
  let expenses = [{ desc: 'Vasos biodegradables y tapas para el turno de la tarde', amount: 85 }, { desc: 'Hielo', amount: 35 }];
  const profileRead = { select: () => profileRead, eq: () => profileRead, abortSignal: () => profileRead,
    single: async () => ({ data: { role: 'cashier', is_active: true }, error: null }) };
  const client = { auth: { getUser: async () => ({ data: { user: { id: owner } }, error: null }) }, from: () => profileRead,
    rpc: () => ({ abortSignal: async () => ({ data: { id: shiftId, cashier_id: owner, user_name: 'Caja de prueba',
      opened_at: '2026-12-03T16:00Z', closed_at: '2026-12-04T00:00Z', starting_cash: 500, total_sales: 3280,
      total_expenses: 120, expected_cash: 2840, counted_cash: 2830, difference: -10,
      expenses_detail: expenses,
    }, error: null }) }) } as unknown as SupabaseClient;
  const config: PrintConfig = { mode: 'mock', directory: process.cwd(), queues, baristaStock: null };
  const request = (body: Record<string, string>) => new Request('http://localhost/api/shift-printing', { method: 'POST', headers: {
    Origin: 'http://localhost', 'X-Pos-Print': '1', 'Content-Type': 'application/json',
  }, body: JSON.stringify(body) });
  const journal = new PrintJournal(':memory:', {
    async prepare() { return { dispose() {}, async submit() {} }; },
  });
  try {
    const state = await handleShiftPrintRequest(request({ shiftId }), client, journal, config, 'smoothies');
    assert.equal(state.jobs[0].state, 'submitted');
    const cut = journal.getDocument(owner, `shift:${shiftId}`, 'customer')!;
    assert.deepEqual(lummaRasterInput(cut).rows.find(row => row.style === 'receipt-total'), {
      style: 'receipt-total', text: 'DIFERENCIA', amount: '-$10.00 MXN',
    });
    const rows = decodedRows(await renderLummaReceipt(powershell, { ...cut, testOnly: true }));
    assert.equal(rows.findIndex(row => row.some(byte => byte)), 40);
    assert.ok(rows.length > 892 && rows.length < 1040);
    expenses = Array.from({ length: 80 }, (_, index) => ({ desc:
      `Almacén ${String(index).padStart(3, '0')} · Materiales de reposición para el cierre del turno y tareas de operación`, amount: 1.50 }));
    const copyId = randomUUID();
    await handleShiftPrintRequest(request({ shiftId, copyId }), client, journal, config, 'smoothies');
    const longCut = journal.getDocument(owner, `shift-copy:${shiftId}:${copyId}`, 'customer')!;
    assert.ok(lummaRasterInput(longCut).rows.length < 512);
    assert.equal(await renderLummaReceipt(powershell, longCut), null);
    assert.match(bluetoothReceiptBytes(longCut).toString('ascii'), /Almacen 079/);
  } finally { journal.close(); }
});

test('a valid sale with over 512 graphic rows keeps its full text fallback',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
    const many = structuredClone(baseline);
    many.items = Array.from({ length: 100 }, (_, index) => ({ id: String(index), quantity: 1,
      product: { id: String(index), name: `Smoothie ${index}`, category: 'Smoothies', basePrice: 100, price: 106,
        displayExtras: Array.from({ length: 6 }, (_, extra) => ({ name: `Suplemento ${index}-${extra}`, price: 1 })) },
    }));
    many.total = 10600;
    many.tender_mxn = 10600;
    many.tender_usd = 0;
    many.change_mxn = 0;
    const document = customerSaleDocument(many, {}, profile);
    assert.ok(lummaRasterInput(document).rows.length > 512);
    assert.equal(await renderLummaReceipt(powershell, document), null);
    const completeReceipt = bluetoothReceiptBytes(document).toString('ascii');
    assert.match(completeReceipt, /Suplemento 0-0/);
    assert.match(completeReceipt, /Suplemento 99-5/);
    assert.match(completeReceipt, /TOTAL\s+\$10600\.00 MXN/);
  });

test('invalid graphical receipt fails preparation even with a nonexistent enrolled USB queue',
  { skip: process.platform !== 'win32' }, async () => {
    const config: PrintConfig = { mode: 'windows', directory: process.cwd(), queues, baristaStock: null,
      smoothiesUsb: { queue: queues.customer, port: 'USB999', driver: 'Fixture Driver', deviceInstanceId: 'USBPRINT\\FIXTURE\\ABSENT' } };
    const bad = customerSaleDocument(baseline, {}, profile);
    bad.receiptGraphic!.amounts[0].amount = '$99.00';
    await assert.rejects(printerAdapter(config).prepare(
      { orderId: baseline.id, ticket: '0001', audience: 'customer', queue: queues.customer,
        state: 'queued', message: '', updatedAt: baseline.created_at, attempts: 1 }, bad), /diseño del ticket/);
  });
