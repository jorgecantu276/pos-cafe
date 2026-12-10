import { test } from 'node:test';
import assert from 'node:assert/strict';
import { customerSaleDocument, type SalePrintDocument } from '../lib/sale-printing';
import { renderReceiptReprint } from '../lib/receipt-reprint';

test('retains saved version 2 logo reprints without creating new version 2 receipts', () => {
  const saved: SalePrintDocument = {title:'Ticket guardado',sections:[['LUUMA FRESH']],styles:[['logo']],receiptBranding:{version:2,qrUrl:'',qrRows:[]}};
  assert.match(renderReceiptReprint(saved, 'completed', 'stored'), /luuma-logo-v1\.png/);
  const doc = customerSaleDocument({ id:'test', ticket_number:1, status:'completed', total:50,
    items:[{id:'item',quantity:1,product:{id:'drink',name:'Smoothie',price:50,category:'Bebidas'}}],
    customer_name:'Ana',order_type:'Para llevar',order_note:'',created_at:'2026-11-21T18:00:00Z',
    payment_method:'tarjeta',tender_mxn:0,tender_usd:0,exchange_rate:16,change_mxn:0 }, {},
    {id:'smoothies',title:'POS Smoothies',ticketPrefix:'Ticket'});
  assert.notEqual(doc.receiptBranding?.version, 2);
});
