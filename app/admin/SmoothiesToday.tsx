'use client';

import Link from 'next/link';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { useCallback } from 'react';
import { loadReport, reportMoney, reportParams, reportQuery, type SalesReport } from '@/lib/reports';
import { useResource } from '@/lib/use-resource';

export default function SmoothiesToday() {
  const load = useCallback(async (signal: AbortSignal) => {
    const { supabase } = await import('@/lib/supabase');
    return loadReport<SalesReport>(supabase, 'pos_sales_report', { ...reportParams(reportQuery('today')), p_search: '' }, signal);
  }, []);
  const { data, loading, error, reload } = useResource(load, null as SalesReport | null);
  const report = loading || error ? null : data;
  const best = report?.top_products?.[0];

  return <section className="smoothie-today" aria-labelledby="smoothie-today-title">
    <header><h2 id="smoothie-today-title">Resumen de hoy</h2><button type="button" className="admin-secondary-button" disabled={loading} onClick={() => void reload()}><RefreshCw size={16} aria-hidden="true" /> Actualizar ventas</button></header>
    {loading ? <p role="status">Consultando ventas…</p> : error ? <p role="alert">No se pudieron consultar las ventas de hoy.</p> : report && <Link href="/admin/ventas" className="smoothie-today-sales">
      <span><small>Ventas de hoy</small><strong>{reportMoney(report.summary.sales)}</strong></span>
      <span><small>Pedidos pagados</small><strong>{report.summary.completed}</strong></span>
      {best && <span><small>Más pedido</small><strong>{best.name}</strong></span>}
      <ArrowRight size={20} aria-hidden="true" />
    </Link>}
  </section>;
}
