import type { Sale, SaleItem } from '@/lib/pos-types';
import { reportMoney } from '@/lib/reports';

export const saleItemName = (item: SaleItem) =>
  item.product_snapshot?.name || (Array.isArray(item.products) ? item.products[0]?.name : item.products?.name) || 'Producto';

function savedAmount(value: number | string | null | undefined) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

const money = (amount: number | null, currency = 'MXN') =>
  amount === null ? 'No registrado' : `${reportMoney(amount)} ${currency}`;
const rateFormat = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 4 });
const paymentMethod = (order: Sale) => order.payment_method?.trim().toLowerCase();
const cashPayment = (order: Sale) => ['cash', 'efectivo', 'mixto'].includes(paymentMethod(order) ?? '');

export function salePaymentLabel(order: Sale) {
  if (['card', 'tarjeta'].includes(paymentMethod(order) ?? '')) return 'Tarjeta';
  if (!cashPayment(order)) return order.payment_method || 'No registrado';
  const pesos = savedAmount(order.tender_mxn);
  const dollars = savedAmount(order.tender_usd);
  if (dollars && pesos !== null) return pesos > 0 ? 'Efectivo MXN + USD' : 'Efectivo USD';
  if (dollars === 0 && pesos !== null) return 'Efectivo MXN';
  return paymentMethod(order) === 'mixto' ? 'Efectivo mixto' : 'Efectivo';
}

export default function SaleDetail({ order }: { order: Sale }) {
  const dollars = savedAmount(order.tender_usd);
  const rate = savedAmount(order.exchange_rate);
  return <div className="workspace-sale-detail">
    <h3>Artículos</h3>
    {order.order_items.length ? <ul className="workspace-sale-lines">
      {order.order_items.map((item, index) => {
        const snapshot = item.product_snapshot;
        const extras = Array.isArray(snapshot?.displayExtras) ? snapshot.displayExtras : null;
        const note = snapshot?.note || (extras === null ? item.notes : null);
        return <li key={index}>
          <div className="workspace-sale-detail-row"><strong>{item.quantity} × {saleItemName(item)}</strong><b>{money(savedAmount(item.total_price))}</b></div>
          {!!extras?.length && <ul className="workspace-sale-extras">
            {extras.map((extra, i) => {
              const amount = savedAmount(extra.price);
              return <li className="workspace-sale-detail-row" key={extra.id ?? i}>
                <span>{extra.name}</span><span>{amount === 0 ? 'Incluido' : amount === null ? 'Precio no registrado' : `+${money(amount)} por pieza`}</span>
              </li>;
            })}
          </ul>}
          {note && <p className="workspace-sale-note">{note}</p>}
        </li>;
      })}
    </ul> : <p>Artículos no registrados.</p>}
    <div className="workspace-sale-detail-row workspace-sale-detail-total"><strong>Total</strong><b>{money(savedAmount(order.total))}</b></div>
    <h3>Pago</h3>
    <dl>
      <div className="workspace-sale-detail-row"><dt>Método</dt><dd>{salePaymentLabel(order)}</dd></div>
      {cashPayment(order) && <>
        <div className="workspace-sale-detail-row"><dt>Recibido MXN</dt><dd>{money(savedAmount(order.tender_mxn))}</dd></div>
        {dollars !== 0 && <div className="workspace-sale-detail-row"><dt>Recibido USD</dt><dd>{money(dollars, 'USD')}</dd></div>}
        {dollars !== null && dollars > 0 && <div className="workspace-sale-detail-row"><dt>Tipo de cambio aplicado</dt><dd>{rate ? `1 USD = $${rateFormat.format(rate)} MXN` : 'No registrado'}</dd></div>}
        <div className="workspace-sale-detail-row"><dt>Cambio MXN</dt><dd>{money(savedAmount(order.change_mxn))}</dd></div>
      </>}
    </dl>
  </div>;
}
