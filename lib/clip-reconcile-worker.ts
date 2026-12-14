import type { SupabaseClient } from '@supabase/supabase-js';
import type { ClipGateway } from './clip-server';
import { withDeadline } from './request-deadline';

type Client = Pick<SupabaseClient,'rpc'>;
type Gateway = Pick<ClipGateway,'status'|'reviewLateNotification'>;
type Job = {requestId:string;kind:'late'|'shift'|'recheck';revision:number};
type WorkerHealth = {lastPass:string;status:'running'|'database_unavailable'};
const globalWorker = globalThis as typeof globalThis & {posClipWorkerHealth?: WorkerHealth};
export function clipReconcileHealth() {
  const health=globalWorker.posClipWorkerHealth;
  return health ? {...health,stale:Date.now()-Date.parse(health.lastPass)>180_000} : null;
}
type WorkerOptions = {db:Client;gateway:(db:Client)=>Gateway;intervalMs?:number;batchSize?:number};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Every mutating RPC made by the gateway shares the queue's transaction-level
// fence. A timed out JavaScript promise can still complete on another process.
function leasedGatewayClient(db:Client,job:Job,lease:string):Client {
  const rpc:Client['rpc'] = (name,args,options) => {
    if (name === 'pos_clip_get') return db.rpc(name,args,options);
    return db.rpc('pos_clip_reconcile_apply',{
      p_worker:lease,p_request:job.requestId,p_revision:job.revision,p_action:name,p_args:args,
    },options);
  };
  return {rpc};
}

// Runs only inside the trusted POS backend. The gateway performs authenticated
// GETs and verified settlement; the worker has no method that initiates a charge.
// Repeated deliveries and restarts are handled by the service-only DB lease.
export class ClipReconcileWorker {
  private readonly intervalMs:number;
  private readonly batchSize:number;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private stopped=true;
  private running:Promise<number>|undefined;

  constructor(private options:WorkerOptions) {
    this.intervalMs=Math.max(1000,Math.min(options.intervalMs ?? 15_000,300_000));
    this.batchSize=Math.max(1,Math.min(Math.trunc(options.batchSize ?? 5),20));
  }

  private async rpc(name:string,args:Record<string,unknown>) {
    const {data,error}=await withDeadline(()=>this.options.db.rpc(name,args),{timeoutMs:12_000});
    if (error) throw Error('Reconciliation database unavailable');
    return data;
  }

  async runOnce():Promise<number> {
    if (this.running) return 0;
    const pass=this.processBatch();this.running=pass;
    try { return await pass; } finally {if(this.running===pass)this.running=undefined;}
  }

  private async processBatch():Promise<number> {
    let count=0;
    for(let index=0;index<this.batchSize;index++) {
      // Use a fresh owner even when the same process reclaims an expired lease.
      const lease=crypto.randomUUID();
      const candidate=await this.rpc('pos_clip_reconcile_claim',{p_worker:lease}) as Job|null;
      if (!candidate) break;
      if (!uuid.test(candidate.requestId) || !['late','shift','recheck'].includes(candidate.kind)
        || !Number.isSafeInteger(candidate.revision) || candidate.revision<0) throw Error('Invalid reconciliation job');
      let success=false;
      try {
        const gateway=this.options.gateway(leasedGatewayClient(this.options.db,candidate,lease));
        if (candidate.kind==='late' || candidate.kind==='recheck') {
          if (candidate.kind==='recheck' && !await this.rpc('pos_clip_reconcile_mark_recheck',{
            p_worker:lease,p_request:candidate.requestId,p_revision:candidate.revision,
          })) throw Error('Recheck changed');
          // Automated service review has no human actor. The verified SQL audit
          // records a null reviewer rather than inventing an administrator.
          await withDeadline(()=>gateway.reviewLateNotification(candidate.requestId,null),{timeoutMs:30_000});
          success=true;
        } else {
          const status=await withDeadline(()=>gateway.status(candidate.requestId,null),{timeoutMs:30_000});
          success=status.state==='completed' || status.state==='failed' || status.state==='canceled';
        }
      } catch { /* No secrets or raw provider payloads are logged or stored. */ }
      await this.rpc('pos_clip_reconcile_finish',{p_worker:lease,p_request:candidate.requestId,
        p_revision:candidate.revision,p_success:success});
      count++;
    }
    return count;
  }

  start() {
    if (!this.stopped) return;
    this.stopped=false;
    const tick=async()=>{
      if(this.stopped)return;
      try {
        await this.runOnce();
        globalWorker.posClipWorkerHealth={lastPass:new Date().toISOString(),status:'running'};
      } catch {
        // Leave the lease to expire. Expose only the worker state, without provider data.
        globalWorker.posClipWorkerHealth={lastPass:new Date().toISOString(),status:'database_unavailable'};
      }
      if(!this.stopped) {
        this.timer=setTimeout(()=>void tick(),this.intervalMs);
        this.timer.unref?.();
      }
    };
    this.timer=setTimeout(()=>void tick(),0);
    this.timer.unref?.();
  }

  async stop() {
    this.stopped=true;
    if(this.timer)clearTimeout(this.timer);
    this.timer=undefined;
    await this.running?.catch(()=>undefined);
  }
}
