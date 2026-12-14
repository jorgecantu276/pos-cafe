import { createClient } from '@supabase/supabase-js';
import { clipSettings } from './clip-config';
import { ClipGateway } from './clip-server';
import { ClipReconcileWorker } from './clip-reconcile-worker';

let worker:ClipReconcileWorker|undefined;

export function startClipReconciler() {
  if (worker) return;
  const config=clipSettings();
  const url=process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey=process.env.SUPABASE_SERVICE_ROLE_KEY;
  // Recover submitted attempts even if automatic creation has been disabled.
  if (!config.tokenReady || !url || !serviceKey) return;
  const db=createClient(url,serviceKey,{auth:{persistSession:false,autoRefreshToken:false}});
  worker=new ClipReconcileWorker({db,gateway:leased=>new ClipGateway(leased,config)});
  worker.start();
}

// Failure of an auxiliary reconciler must never prevent Caja from starting.
export async function startReconcilerSafely(start:()=>Promise<void>,warn:()=>void=()=>console.warn('No se pudo iniciar la conciliación automática de Clip.')) {
  try { await start(); } catch { warn(); }
}
