import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { customerSaleDocument } from '../lib/sale-printing';
import { renderReceiptReprint } from '../lib/receipt-reprint';
import { selectPosProfile } from '../lib/pos-profile';

test('Luuma receipts use the supplied logo in new and reprinted documents', () => {
  const profile = selectPosProfile('smoothies');
  assert.equal(profile.brand, 'Luuma Fresh');
  const doc = customerSaleDocument({ id:'test', ticket_number:1, status:'completed', total:50,
    items:[{id:'item',quantity:1,product:{id:'drink',name:'Smoothie',price:50,category:'Bebidas'}}],
    customer_name:'Ana',order_type:'Para llevar',order_note:'',created_at:'2026-11-21T18:00:00Z',
    payment_method:'tarjeta',tender_mxn:0,tender_usd:0,exchange_rate:16,change_mxn:0 }, {}, profile);
  assert.equal(doc.receiptBranding?.version, 2);
  assert.equal(doc.styles?.[0][0], 'logo');
  assert.match(renderReceiptReprint(doc, 'completed', 'stored'), /luuma-logo-v1\.png/);
  if (process.platform === 'win32') {
    const result = spawnSync(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-NonInteractive','-File','scripts/printing/windows-print.ps1','-LayoutOnly'],
      { input: JSON.stringify({...doc, fontPoints:11, widthMm:72, heightMm:210}) + '\n', encoding:'utf8', timeout:30000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /LUUMA FRESH/);
  }
});
