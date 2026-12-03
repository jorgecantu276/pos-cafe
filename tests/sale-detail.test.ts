import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SaleDetail, { salePaymentLabel } from '../app/admin/ventas/SaleDetail';
import type { Sale } from '../lib/pos-types';

const sale: Sale = {
  id: 'fixture', ticket_number: 1, created_at: '2026-12-03T17:00:00Z', total: 270, payment_method: 'mixto',
  status: 'completed', tender_mxn: '20.00', tender_usd: 14, exchange_rate: '18.1250', change_mxn: 3.75,
  order_items: [{
    quantity: 2, unit_price: 135, total_price: 270, notes: 'La nota y los extras figuran en la copia guardada',
    products: { name: 'Nombre nuevo en el menú' }, product_snapshot: {
      id: 'product', name: 'Mango 16 oz', category: 'Smoothies', price: 135, basePrice: 110,
      displayExtras: [{ name: 'Proteína', price: 25 }, { name: 'Canela', price: 0 }],
      note: 'Sin hielo',
    },
  }],
};

test('sales detail shows the saved sizes, extras, tender and rate without recalculating totals', () => {
  const detail = renderToStaticMarkup(createElement(SaleDetail, { order: sale }));
  for (const value of ['2 × Mango 16 oz', 'Proteína', '+$25.00 MXN por pieza', 'Canela', 'Incluido', 'Sin hielo', '$270.00 MXN',
    'Efectivo MXN + USD', '$20.00 MXN', '$14.00 USD', '1 USD = $18.125 MXN', '$3.75 MXN'])
    assert.ok(detail.includes(value), value);
  assert.doesNotMatch(detail, /Nombre nuevo|La nota y los extras figuran/);
  assert.equal(salePaymentLabel({ ...sale, tender_mxn: 0 }), 'Efectivo USD');
  assert.equal(salePaymentLabel({ ...sale, tender_usd: 0 }), 'Efectivo MXN');
});

test('sales detail preserves unknown historical amounts and does not show cash fields for card', () => {
  const history: Sale = { ...sale, payment_method: 'cash', tender_mxn: null, tender_usd: 4, exchange_rate: null, change_mxn: null,
    order_items: [{ ...sale.order_items[0], product_snapshot: null, notes: 'Nota antigua' }] };
  const detail = renderToStaticMarkup(createElement(SaleDetail, { order: history }));
  assert.match(detail, /Nota antigua/);
  assert.match(detail, /Recibido MXN<\/dt><dd>No registrado/);
  assert.match(detail, /Tipo de cambio aplicado<\/dt><dd>No registrado/);
  assert.match(detail, /Cambio MXN<\/dt><dd>No registrado/);
  const card = renderToStaticMarkup(createElement(SaleDetail, { order: { ...history, payment_method: 'tarjeta' } }));
  assert.match(card, /Tarjeta/);
  assert.doesNotMatch(card, /Recibido|Cambio MXN/);
});
