import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { SavedOrder } from './checkout';
import { saleDocuments, printDocumentProfile, type ReceiptOptions, type PrintAudience, type PrintQueues, type SalePrintDocuments, type SalePrintDocument, type SalePrintJob, type PrintState } from './sale-printing';

// Node 24 LTS is the print dispatch runtime. Keep the journal outside release folders.
interface Row { order_id: string; owner: string; ticket: string; audience: PrintAudience; queue: string; document: string; state: PrintState; message: string; attempts: number; claim: string | null; lease: number; updated: string }
export interface PreparedPrint { submit(): Promise<void>; dispose(): void }
export interface PrintAdapter { prepare(job: SalePrintJob, document: SalePrintDocument): Promise<PreparedPrint> }
export type PrintRecoveryAction = 'retry' | 'confirm_printed' | 'replace_missing';
export interface PrintRecovery { requestId: string; actor: string; owner: string; orderId: string; audience: PrintAudience; action: PrintRecoveryAction; reason: string }
export interface PrintRecoveryAudit extends PrintRecovery { previousState: string; createdAt: string; ticket: string }
export interface PrintUsbReroute {
  requestId: string; actor: string; owner: string; orderId: string; reason: string;
  previousQueue: string; targetQueue: string; targetBinding: string;
}
export interface PrintUsbRerouteAudit extends Omit<PrintUsbReroute, 'targetBinding'> {
  action: 'reroute_usb'; audience: 'customer'; previousState: 'blocked'; createdAt: string; ticket: string;
}
export class PrintCopyPending extends Error {
  constructor() { super('Hay una impresión pendiente. Revisa su estado antes de pedir otra copia.'); }
}
interface ExclusiveCopies { originalId: string; copyPrefix: string }
export const isSerialPrintQueue = (value: unknown): value is string => typeof value === 'string' && /^COM[1-9]\d{0,2}$/.test(value);
const originalSaleId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A replacement can move a submitted or uncertain job back to blocked. Its
// durable recovery history must still exclude it from a pre-dispatch reroute.
const usbReroutePredicate = `j.audience='customer' AND j.state='blocked' AND NOT EXISTS (
  SELECT 1 FROM recovery_audit a WHERE a.order_id=j.order_id AND a.audience=j.audience
  AND (a.action<>'retry' OR a.previous_state NOT IN ('queued','blocked','preparing')))`;
export function receiptPrintGroup(orderId: string): ExclusiveCopies {
  const originalId = orderId.toLowerCase();
  return { originalId, copyPrefix: `receipt-copy:${originalId}:` };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

export class PrintJournal {
  private db: DatabaseSync;
  constructor(filename: string, private adapter: PrintAdapter, private clock = Date.now) {
    const probe = new DatabaseSync(':memory:');
    try {
      const { version } = probe.prepare('SELECT sqlite_version() AS version').get() as { version: string };
      const [major, minor, patch] = version.split('.').map(Number);
      if (!(major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3)))))
        throw new Error('Actualiza el runtime de impresión: se requiere SQLite 3.51.3 o posterior. Conserva el registro existente.');
    } finally { probe.close(); }
    mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS sale_sources (order_id TEXT PRIMARY KEY, owner TEXT NOT NULL, source_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        order_id TEXT NOT NULL, owner TEXT NOT NULL, ticket TEXT NOT NULL, audience TEXT NOT NULL,
        queue TEXT NOT NULL, document TEXT NOT NULL, state TEXT NOT NULL, message TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, claim TEXT, lease INTEGER NOT NULL DEFAULT 0, updated TEXT NOT NULL,
        PRIMARY KEY(order_id,audience));
      CREATE TABLE IF NOT EXISTS recovery_audit (
        request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, owner TEXT NOT NULL, order_id TEXT NOT NULL, audience TEXT NOT NULL,
        action TEXT NOT NULL, reason TEXT NOT NULL, previous_state TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usb_reroute_audit (
        request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, owner TEXT NOT NULL, order_id TEXT NOT NULL,
        previous_queue TEXT NOT NULL, target_queue TEXT NOT NULL, target_binding TEXT NOT NULL,
        reason TEXT NOT NULL, created_at TEXT NOT NULL);`);
  }
  close() { this.db.close(); }
  private now() { return new Date(this.clock()).toISOString(); }
  private view(row: Row): SalePrintJob {
    return { orderId: row.order_id, ticket: row.ticket, audience: row.audience, queue: row.queue,
      state: row.state === 'submitting' && row.lease < this.clock() ? 'uncertain' : row.state,
      message: row.state === 'submitting' && row.lease < this.clock() ? 'Envío sin confirmar. Revisa el papel y la cola de Windows antes de reponer esta copia.' : row.message,
      attempts: row.attempts, updatedAt: row.updated };
  }
  list(owner: string): SalePrintJob[] {
    // Pending jobs are never hidden by a page of newer successful sales.
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE owner=? AND state<>'submitted'
      UNION ALL SELECT * FROM (SELECT * FROM jobs WHERE owner=? AND state='submitted' ORDER BY updated DESC LIMIT 20)
      ORDER BY updated DESC`).all(owner, owner) as Row[];
    return rows.map(row => this.view(row));
  }
  get(owner: string, orderId: string): SalePrintJob[] {
    return (this.db.prepare('SELECT * FROM jobs WHERE owner=? AND order_id=? ORDER BY audience').all(owner, orderId) as Row[]).map(row => this.view(row));
  }
  getDocument(owner: string, orderId: string, audience: PrintAudience): SalePrintDocument | undefined {
    const row = this.db.prepare('SELECT document FROM jobs WHERE owner=? AND order_id=? AND audience=?')
      .get(owner, orderId, audience) as Pick<Row, 'document'> | undefined;
    return row ? JSON.parse(row.document) as SalePrintDocument : undefined;
  }
  listRegister(owner:string):SalePrintJob[] {
    const shared=this.db.prepare(`SELECT * FROM jobs WHERE owner<>? AND order_id LIKE 'phone:%' AND state NOT IN ('submitted','cancelled')
      UNION ALL SELECT * FROM (SELECT * FROM jobs WHERE owner<>? AND order_id LIKE 'phone:%' AND state IN ('submitted','cancelled') ORDER BY updated DESC LIMIT 20)`).all(owner,owner) as Row[];
    return [...this.list(owner),...shared.map(row=>this.view(row))];
  }
  listAll(): (SalePrintJob & { cashierId: string; canRetry: boolean })[] {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE state NOT IN ('submitted','cancelled')
      UNION ALL SELECT * FROM (SELECT * FROM jobs WHERE state IN ('submitted','cancelled') ORDER BY updated DESC LIMIT 20)
      ORDER BY updated DESC`).all() as Row[];
    return rows.map(row => ({ ...this.view(row), cashierId: row.owner,
      canRetry:['queued','blocked'].includes(row.state)||(row.state==='preparing'&&row.lease<this.clock()) }));
  }
  recoveryHistory(): PrintRecoveryAudit[] {
    return (this.db.prepare(`SELECT a.*,j.ticket FROM recovery_audit a JOIN jobs j ON j.order_id=a.order_id AND j.audience=a.audience
      ORDER BY a.created_at DESC,a.request_id DESC LIMIT 50`).all() as Record<string,string>[])
      .map(row => ({ requestId: row.request_id, actor: row.actor, owner: row.owner, orderId: row.order_id,
        audience: row.audience as PrintAudience, action: row.action as PrintRecoveryAction, reason: row.reason,
        previousState: row.previous_state, createdAt: row.created_at,ticket:row.ticket }));
  }
  usbRerouteHistory(): PrintUsbRerouteAudit[] {
    return (this.db.prepare(`SELECT a.*,j.ticket FROM usb_reroute_audit a
      JOIN jobs j ON j.order_id=a.order_id AND j.audience='customer' AND j.owner=a.owner
      ORDER BY a.created_at DESC,a.request_id DESC LIMIT 50`).all() as Record<string,string>[])
      .map(row => ({ requestId:row.request_id,actor:row.actor,owner:row.owner,orderId:row.order_id,
        action:'reroute_usb',audience:'customer',previousState:'blocked',reason:row.reason,createdAt:row.created_at,
        previousQueue:row.previous_queue,targetQueue:row.target_queue,ticket:row.ticket }));
  }
  usbRerouteCandidates(): Set<string> {
    const rows = this.db.prepare(`SELECT j.order_id,j.queue FROM jobs j WHERE ${usbReroutePredicate}`)
      .all() as Pick<Row, 'order_id' | 'queue'>[];
    return new Set(rows.filter(row => originalSaleId.test(row.order_id) && isSerialPrintQueue(row.queue)).map(row => row.order_id));
  }
  usbRerouteBinding(owner: string, orderId: string): string | undefined {
    const row = this.db.prepare(`SELECT target_binding FROM usb_reroute_audit WHERE owner=? AND order_id=?
      ORDER BY created_at DESC,request_id DESC LIMIT 1`).get(owner, orderId) as { target_binding: string } | undefined;
    return row?.target_binding;
  }
  rerouteBlockedOriginalToUsb(input: PrintUsbReroute) {
    if (!originalSaleId.test(input.orderId) || !isSerialPrintQueue(input.previousQueue) || input.previousQueue === input.targetQueue)
      throw new Error('Selecciona un ticket original de la conexión anterior.');
    const conflict = 'La solicitud de cambio pertenece a otra revisión.';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT * FROM usb_reroute_audit WHERE request_id=?').get(input.requestId) as Record<string,string> | undefined;
      if (old) {
        if (old.actor !== input.actor || old.owner !== input.owner || old.order_id !== input.orderId || old.reason !== input.reason
          || old.previous_queue !== input.previousQueue || old.target_queue !== input.targetQueue || old.target_binding !== input.targetBinding)
          throw new Error(conflict);
        this.db.exec('COMMIT'); return;
      }
      if (this.db.prepare('SELECT 1 FROM recovery_audit WHERE request_id=?').get(input.requestId)) throw new Error(conflict);
      const now = this.now();
      const changed = this.db.prepare(`UPDATE jobs AS j SET queue=?,claim=NULL,lease=0,updated=?,message=?
        WHERE j.order_id=? AND j.owner=? AND j.queue=? AND ${usbReroutePredicate}`)
        .run(input.targetQueue, now, 'Impresora USB asignada. Reintenta el ticket original para imprimirlo.',
          input.orderId, input.owner, input.previousQueue);
      if (!changed.changes) throw new Error('El ticket cambió de estado o pudo haberse enviado. Actualiza la lista y revisa su historial.');
      this.db.prepare(`INSERT INTO usb_reroute_audit (request_id,actor,owner,order_id,previous_queue,target_queue,target_binding,reason,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(input.requestId,input.actor,input.owner,input.orderId,input.previousQueue,input.targetQueue,input.targetBinding,input.reason,now);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private assertNoOtherPendingCopy(orderId: string, group: ExclusiveCopies) {
    if (this.db.prepare(`SELECT 1 FROM jobs WHERE
      (order_id=? OR order_id GLOB ?) AND order_id<>? AND audience='customer'
      AND state NOT IN ('submitted','cancelled') LIMIT 1`)
      .get(group.originalId, group.copyPrefix + '*', orderId)) throw new PrintCopyPending();
  }
  authorizeRecovery(input: PrintRecovery, exclusiveCopies?: ExclusiveCopies) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT * FROM recovery_audit WHERE request_id=?').get(input.requestId) as Record<string,string> | undefined;
      if (old) {
        if (old.actor !== input.actor || old.owner !== input.owner || old.order_id !== input.orderId || old.audience !== input.audience
          || old.action !== input.action || old.reason !== input.reason) throw new Error('La recuperación pendiente pertenece a otra revisión.');
        this.db.exec('COMMIT'); return;
      }
      if (this.db.prepare('SELECT 1 FROM usb_reroute_audit WHERE request_id=?').get(input.requestId))
        throw new Error('La recuperación pendiente pertenece a otra revisión.');
      const row = this.db.prepare('SELECT * FROM jobs WHERE owner=? AND order_id=? AND audience=?').get(input.owner,input.orderId,input.audience) as Row | undefined;
      if (!row) throw new Error('No existe esta copia en el registro local.');
      const uncertain = row.state === 'uncertain' || (row.state === 'submitting' && row.lease < this.clock());
      if (input.action === 'retry') {
        if (!['queued','blocked'].includes(row.state) && !(row.state === 'preparing' && row.lease < this.clock()))
          throw new Error('Comprueba el estado de esta copia antes de reintentar.');
      } else {
        if (!uncertain && !(input.action === 'replace_missing' && row.state === 'submitted'))
          throw new Error('Actualiza el estado de esta copia antes de resolverla.');
        if (input.action === 'replace_missing' && exclusiveCopies) this.assertNoOtherPendingCopy(input.orderId, exclusiveCopies);
        this.db.prepare(`UPDATE jobs SET state=?,message=?,claim=NULL,lease=0,updated=? WHERE owner=? AND order_id=? AND audience=?`)
          .run(input.action === 'confirm_printed' ? 'submitted' : 'blocked', input.action === 'confirm_printed'
            ? 'El responsable confirmó la salida en papel.' : 'Reposición autorizada tras revisar el papel y la cola de Windows.',
          this.now(),input.owner,input.orderId,input.audience);
      }
      this.db.prepare('INSERT INTO recovery_audit VALUES(?,?,?,?,?,?,?,?,?)')
        .run(input.requestId,input.actor,input.owner,input.orderId,input.audience,input.action,input.reason,row.state,this.now());
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  cancel(owner: string, orderId: string) {
    const message = orderId.startsWith('receipt-copy:') ? 'La venta cambió. Solicita una nueva reimpresión.'
      : orderId.startsWith('phone:') ? 'Pedido cancelado. No enviar a preparación.' : 'Venta cancelada. No enviar a preparación.';
    this.db.prepare(`UPDATE jobs SET state='cancelled',message=?,updated=?
      WHERE owner=? AND order_id=? AND state IN ('queued','blocked','preparing')`).run(message,this.now(), owner, orderId);
  }
  ensure(owner: string, order: SavedOrder, queues: PrintQueues, options: ReceiptOptions = {}, only?: PrintAudience,
    exclusiveCopies?: ExclusiveCopies) {
    const documents = saleDocuments(order, options);
    this.ensureDocuments(owner,order,queues,documents,only,exclusiveCopies);
  }
  ensureDocuments(owner:string,sourceDocument:{id:string;ticket_number:string|number},queues:PrintQueues,documents:SalePrintDocuments,only?:PrintAudience,
    exclusiveCopies?: ExclusiveCopies) {
    const order=sourceDocument;
    const sourceHash = createHash('sha256').update(JSON.stringify(canonical(sourceDocument))).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const source = this.db.prepare('SELECT * FROM sale_sources WHERE order_id=?').get(order.id) as { owner: string; source_hash: string } | undefined;
      if (source && (source.owner !== owner || source.source_hash !== sourceHash)) throw new Error('La identidad de impresión ya pertenece a otro comprobante.');
      if (!source && exclusiveCopies) this.assertNoOtherPendingCopy(order.id, exclusiveCopies);
      if (!source) this.db.prepare('INSERT INTO sale_sources VALUES(?,?,?)').run(order.id, owner, sourceHash);
      // Existing source identities retain exactly their original copies, including
      // older per-dessert stickers. A template update never adds a new handoff.
      const stored = this.get(owner,order.id);
      const audiences:PrintAudience[] = source ? stored.map(job=>job.audience)
        : (Object.keys(documents) as PrintAudience[]).filter(audience => {
          const document = documents[audience];
          return document?.sections.length || document?.blockedReason;
        });
      for (const audience of only ? audiences.filter(audience=>audience===only) : audiences) {
        const old = this.db.prepare('SELECT * FROM jobs WHERE order_id=? AND audience=?').get(order.id, audience) as Row | undefined;
        if (old) {
          if (old.owner !== owner) throw new Error('La identidad de impresión ya pertenece a otro comprobante.');
          // A later template/locale update must not replace the saved document
          // or prevent retrying the original unsubmitted barista copy.
          // Existing jobs keep the original queue even when configuration changes.
          if (audience === 'customer' && documents.customer.issuerComplete === true
            && JSON.parse(old.document).issuerComplete !== true && !JSON.parse(old.document).testOnly) {
            // Complete a withheld draft only before any possible Windows handoff.
            this.db.prepare(`UPDATE jobs SET document=? WHERE order_id=? AND audience='customer' AND state IN ('queued','blocked')`)
              .run(JSON.stringify(documents.customer), order.id);
          }
          continue;
        }
        const document=documents[audience]!;
        const queue=audience==='desserts'
          ? printDocumentProfile(audience,document)==='barista'?queues.barista:queues.desserts??queues.customer
          : queues[audience];
        this.db.prepare(`INSERT INTO jobs(order_id,owner,ticket,audience,queue,document,state,message,updated)
          VALUES(?,?,?,?,?,?,'queued','Pendiente de envío',?)`).run(order.id, owner, String(order.ticket_number), audience, queue, JSON.stringify(document), this.now());
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async dispatch(owner: string, orderId: string, only?: PrintAudience, eligible?: () => Promise<boolean>) {
    const stored=this.get(owner,orderId).map(job=>job.audience);
    const audiences=(['customer','barista','desserts'] as PrintAudience[]).filter(audience=>stored.includes(audience));
    await Promise.all((only ? audiences.filter(audience=>audience===only) : audiences).map(audience => this.send(owner, orderId, audience, eligible)));
    return this.get(owner, orderId);
  }
  private async send(owner: string, orderId: string, audience: PrintAudience, eligible?: () => Promise<boolean>) {
    const claim = randomUUID();
    // Expired preparation is safe to reclaim: the old worker must win the CAS below
    // before it can touch the spooler. A submitting/uncertain job is NEVER reclaimed.
    const claimed = this.db.prepare(`UPDATE jobs SET state='preparing',claim=?,lease=?,updated=?,message='Comprobando impresora',attempts=attempts+1
      WHERE owner=? AND order_id=? AND audience=? AND (state IN ('queued','blocked') OR (state='preparing' AND lease<?))`)
      .run(claim, this.clock() + 60_000, this.now(), owner, orderId, audience, this.clock());
    if (!claimed.changes) return;
    const row = this.db.prepare('SELECT * FROM jobs WHERE order_id=? AND audience=?').get(orderId, audience) as Row;
    let prepared: PreparedPrint | undefined;
    let submitting = false;
    try {
      const document: SalePrintDocument = JSON.parse(row.document);
      if (document.blockedReason) throw new Error(document.blockedReason);
      prepared = await this.adapter.prepare(this.view(row), document);
      // Preparation can wait on Windows. Re-read authoritative eligibility only
      // after it completes, before the durable handoff fence. An already handed
      // off Windows job cannot be recalled by a later database cancellation.
      if (eligible && !await eligible()) { this.cancel(owner, orderId); return; }
      const changed = this.db.prepare(`UPDATE jobs SET state='submitting',lease=?,updated=?,message='Entregando a Windows'
        WHERE order_id=? AND audience=? AND claim=? AND state='preparing'`).run(this.clock() + 120_000, this.now(), orderId, audience, claim);
      if (!changed.changes) return;
      submitting = true; // Durable commit BEFORE the first potentially printing call.
      await prepared.submit();
      this.db.prepare(`UPDATE jobs SET state='submitted',message=?,updated=?
        WHERE order_id=? AND audience=? AND claim=?`).run(orderId.startsWith('phone:')?'Enviado a Windows. Si falta la comanda, revisa el papel y la cola antes de reponerla.':'Enviado a Windows. Si no salió, revisa el papel y la cola. No vuelvas a cobrar.',this.now(), orderId, audience, claim);
    } catch (error) {
      const message = submitting ? 'Envío sin confirmar. Revisa el papel y la cola de Windows antes de reponer esta copia.'
        : (error instanceof Error ? error.message : 'No se pudo preparar la impresora.');
      this.db.prepare(`UPDATE jobs SET state=?,message=?,updated=? WHERE order_id=? AND audience=? AND claim=? AND state IN ('preparing','submitting')`)
        .run(submitting ? 'uncertain' : 'blocked', message, this.now(), orderId, audience, claim);
    } finally { prepared?.dispose(); }
  }
}
