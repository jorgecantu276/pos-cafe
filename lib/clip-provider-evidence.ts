// Authenticated Clip GET responses are observations, not authority to charge or
// mutate a sale. Keep financial proof separate from proof a reader has finished.
type Row = Record<string, unknown>;
type Status = 'PENDING'|'IN_PROCESS'|'APPROVED'|'COMPLETED'|'CANCELED'|'REJECTED'|'REFUNDED';
type Reason = 'identity_mismatch'|'unknown_status'|'invalid_money'|'payment_pending'|'verified_approval'|'verified_refund'
  |'verified_zero_detail'|'sparse_chip'|'sparse_before_card'|'sparse_support'|'contradictory_rejection'|'conflicting_amounts'|'unsupported_detail';

export type ClipEvidenceContext = {
  requestId:string; providerId:string; storedProviderId?:string|null; terminalSerial:string|null;
  expectedCents:number; webhookRevision:number; providerPaymentSeen?:boolean;
};

type Base = {
  referenceMatched:boolean; matchesIntent:boolean; paymentEvidence:boolean; readerEnded:boolean;
  readerProof:'serial_verified'|'linked_detail'|'linked_sparse_end'|null;
  serialVerified:boolean; lateNoChargeEligible:boolean; status:Status|null; reason:Reason;
};
type Identity = {reference:string;device:string;currency:'MXN'};
type SaleEvidence = Identity & {amount_cents:number;paid_cents:number;tip_cents:number;status:'APPROVED'|'COMPLETED';transaction:string;
  webhook_revision:number;transaction_paid_cents?:number;loyalty_cents?:number};
type CancellationEvidence = Identity & {amount_cents:number;paid_cents:0;tip_cents:0;status:'CANCELED'|'REJECTED';transaction:'';
  webhook_revision:number;provider_rejection_code?:'CD-CHIP-CANNOT-READ'};
type RefundEvidence = Identity & {transaction:string;refunded_cents:number;provider_reversal_code?:'RE-REF02'};
type SupportEvidence = Omit<CancellationEvidence,'transaction'|'provider_rejection_code'> & {detail_paid_amount_cents:number};
export type ClipProviderEvidence = Base & (
  | {kind:'approved';evidence:SaleEvidence;cardCents:number;loyaltyCents:number}
  | {kind:'refunded';evidence:RefundEvidence}
  | {kind:'canceled';evidence:CancellationEvidence;proof:'complete_zero_detail'|'sparse_chip'|'sparse_cancel'|'sparse_paused'|'sparse_support'}
  | {kind:'pending'}
  | {kind:'conflicting';noCaptureSupportEvidence?:SupportEvidence}
  | {kind:'unsupported'}
);

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const statuses = ['PENDING','IN_PROCESS','APPROVED','COMPLETED','CANCELED','REJECTED','REFUNDED'] as const;
const chipReadRejection = 'CD-CHIP-CANNOT-READ';
const pauseRejection = 'TX-CANCELLED-BY-PAUSE';
const object = (value:unknown):Row|null => value && typeof value==='object' && !Array.isArray(value) ? value as Row : null;
const statusOf = (value:unknown):Status|null => statuses.includes(value as Status) ? value as Status : null;

export function clipCents(value:unknown):number {
  if (!['string','number'].includes(typeof value) || !/^\d{1,8}(?:\.\d{1,2})?$/.test(String(value))) throw Error('Importe CLIP inválido');
  const cents=Math.round(Number(value)*100);
  if (!Number.isSafeInteger(cents)) throw Error('Importe CLIP inválido');
  return cents;
}

export function noLoyaltyRedemption(loyalty:unknown):boolean {
  if (loyalty==null) return true;
  const value=object(loyalty);
  return !!value && (value.apply==='false' || value.apply===false || value.apply==='not_allowed')
    && (value.amount==null || clipCents(value.amount)===0)
    && (value.spent_points==null || value.spent_points===0);
}

const deviceOf = (row:Row) => object(row.device)?.id;
const intentOf = (row:Row) => object(row.metadata)?.pinpad_request_id;
const loyaltyOf = (row:Row) => object(object(row.payment_method)?.card)?.loyalty;
const positive = (value:unknown) => (typeof value==='number' || typeof value==='string') && Number(value)>0;
const optionalZero = (values:unknown[]) => values.every(value=>clipCents(value??0)===0);
const optionalEquals = (values:unknown[], cents:number) => values.every(value=>value==null || clipCents(value)===cents);

export function classifyClipProviderEvidence(input:unknown,ctx:ClipEvidenceContext):ClipProviderEvidence {
  const {requestId,providerId,storedProviderId,terminalSerial,expectedCents,webhookRevision,providerPaymentSeen}=ctx;
  const data=object(input);
  const status=statusOf(data?.status);
  const reference=`pos-${requestId}`;
  const referenceMatched=!!data && data.pinpad_request_id===providerId && data.reference===reference;
  const detail=object(data?.detail), pages=object(detail?.pages);
  const rows=Array.isArray(detail?.results) ? detail.results : null;
  const results=rows?.map(object);
  const paymentEvidence=referenceMatched && (status==='COMPLETED'||status==='APPROVED'
    || [data?.amount_paid,data?.paid_amount,data?.captured_amount,data?.amount_captured,data?.amount_refunded].some(positive)
    || !!results?.some(row=>row && (typeof row.status==='string' && row.status.toLowerCase()==='approved'
      || [row.paid_amount,row.amount_paid,row.captured_amount,row.amount_captured,row.amount_refunded].some(positive))));
  const base:Base={referenceMatched,matchesIntent:false,paymentEvidence,readerEnded:false,readerProof:null,serialVerified:false,
    lateNoChargeEligible:false,status,reason:'identity_mismatch'};
  if (!data) return {...base,kind:'unsupported',reason:'unsupported_detail'};
  if (!referenceMatched || !terminalSerial || !Number.isSafeInteger(expectedCents) || expectedCents<0
    || !Number.isSafeInteger(webhookRevision) || webhookRevision<0 || (storedProviderId!=null && storedProviderId!==providerId)) return {...base,kind:'conflicting'};
  try {
    if (clipCents(data.amount)!==expectedCents || (data.serial_number_pos!=null && data.serial_number_pos!==terminalSerial)
      || results?.some(row=>!row || (deviceOf(row)!=null && deviceOf(row)!==terminalSerial) || (intentOf(row)!=null && intentOf(row)!==providerId)))
      return {...base,kind:'conflicting'};
    base.matchesIntent=true;
    base.serialVerified=data.serial_number_pos===terminalSerial
      || (data.serial_number_pos==null && !!results?.length && results.every(row=>row && deviceOf(row)===terminalSerial));
  } catch { return {...base,kind:'conflicting',reason:'invalid_money'}; }
  if (!status) return {...base,kind:'unsupported',reason:'unknown_status'};
  if (status==='PENDING'||status==='IN_PROCESS') return {...base,kind:'pending',reason:'payment_pending'};

  const canceled=status==='CANCELED'||status==='REJECTED';
  const single=pages?.total===1 && pages.total_results===1 && results?.length===1 ? results[0] : null;
  const completeDetail=!!results && pages?.total_results===results.length && (pages.total===1 || (pages.total===0 && results.length===0));
  const chipRejected=status==='REJECTED' && object(data.error)?.code===chipReadRejection;
  const paused=status==='REJECTED' && object(data.error)?.code===pauseRejection;
  const noReceipt=data.transaction_id==null && data.receipt_no==null && data.receipt_number==null;
  const noSplitRetry=(data.is_split_payment_enabled==null || data.is_split_payment_enabled===false)
    && (data.is_retry_enabled==null || data.is_retry_enabled===false);
  const sparse=data.detail==null && noReceipt && noSplitRetry;
  const linkedDetail=data.serial_number_pos==null && storedProviderId===providerId && completeDetail && !!results?.length
    && results.every(row=>row && intentOf(row)===providerId && (deviceOf(row)===terminalSerial || row.device==null));
  const summaryMoney=[data.amount_paid,data.paid_amount,data.captured_amount,data.amount_captured,data.amount_refunded,data.tip_amount];
  const identity:Identity={reference,device:terminalSerial,currency:'MXN'};
  // Explicit device/detail proof can end a reader reservation even when the
  // financial response is contradictory; sparse proof has a stricter fence.
  base.readerEnded=(canceled||status==='APPROVED'||status==='COMPLETED') && (base.serialVerified||linkedDetail);
  if (base.readerEnded) base.readerProof=base.serialVerified ? 'serial_verified' : 'linked_detail';
  try {
    const linkedSparseEnd=storedProviderId===providerId && data.serial_number_pos==null && (status==='CANCELED'||paused)
      && sparse && !paymentEvidence && !providerPaymentSeen && optionalZero(summaryMoney);
    base.readerEnded ||= linkedSparseEnd;
    if (linkedSparseEnd && base.readerProof==null) base.readerProof='linked_sparse_end';
    if (single && expectedCents>0 && single.currency==='MXN') {
      const refund=Array.isArray(single.refunds) && single.refunds.length===1 ? object(single.refunds[0]) : null;
      const declaredRefund=deviceOf(single)===terminalSerial && ['COMPLETED','APPROVED','REFUNDED'].includes(status)
        && ['approved','refunded'].includes(String(single.status)) && clipCents(data.amount_paid)===expectedCents;
      const chipReversal=status==='REJECTED' && single.status==='refunded' && object(single.status_detail)?.code==='RE-REF02'
        && intentOf(single)===providerId && (single.device==null || deviceOf(single)===terminalSerial) && noSplitRetry
        && clipCents(data.amount_paid)===0 && refund?.type==='total' && refund.status==='refunded'
        && refund.reversal_initiator==='CD' && clipCents(refund.amount)===expectedCents;
      if ((declaredRefund||chipReversal) && clipCents(single.paid_amount)===expectedCents
        && optionalEquals([data.paid_amount,data.captured_amount,data.amount_captured,single.amount_paid,single.captured_amount,single.amount_captured],expectedCents)
        && optionalZero([data.tip_amount]) && noLoyaltyRedemption(loyaltyOf(single)) && typeof single.transaction_id==='string' && uuid.test(single.transaction_id)
        && clipCents(single.amount)===expectedCents && clipCents(single.amount_refunded)===expectedCents && clipCents(single.tip_amount)===0
        && optionalEquals([data.amount_refunded],expectedCents)) {
        return {...base,kind:'refunded',reason:'verified_refund',evidence:{...identity,transaction:single.transaction_id,
          refunded_cents:expectedCents,...(chipReversal ? {provider_reversal_code:'RE-REF02'} : {})}};
      }
    }

    if (status==='APPROVED'||status==='COMPLETED') {
      if (!single) return {...base,kind:'unsupported',reason:'unsupported_detail'};
      const paid=clipCents(data.amount_paid),tip=clipCents(data.tip_amount??single.tip_amount);
      const card=clipCents(single.paid_amount),loyalty=object(loyaltyOf(single));
      const points=card!==paid && loyalty?.apply==='true' && typeof loyalty.spent_points==='number'
        && Number.isSafeInteger(loyalty.spent_points) && loyalty.spent_points>0 ? clipCents(loyalty.amount) : 0;
      const mixed=card>0 && points>0 && card+points===paid;
      if (paid!==expectedCents || tip!==0 || !optionalZero([data.amount_refunded])
        || !optionalEquals([data.paid_amount,data.captured_amount,data.amount_captured],paid)
        || (card===paid && !noLoyaltyRedemption(loyaltyOf(single))) || !optionalEquals([single.amount_paid,single.captured_amount,single.amount_captured],card)
        || single.status!=='approved' || single.currency!=='MXN' || deviceOf(single)!==terminalSerial || clipCents(single.amount)!==paid
        || (card!==paid && !mixed) || clipCents(single.tip_amount)!==0 || clipCents(single.amount_refunded)!==0
        || typeof single.transaction_id!=='string' || !uuid.test(single.transaction_id))
        return {...base,kind:'conflicting',reason:'conflicting_amounts'};
      return {...base,kind:'approved',reason:'verified_approval',cardCents:card,loyaltyCents:points,
        evidence:{...identity,amount_cents:expectedCents,paid_cents:paid,tip_cents:tip,status,transaction:single.transaction_id,
          webhook_revision:webhookRevision,...(mixed ? {transaction_paid_cents:card,loyalty_cents:points} : {})}};
    }
    if (!canceled) return {...base,kind:'unsupported',reason:'unsupported_detail'};

    if (status==='REJECTED' && data.amount_paid!=null && clipCents(data.amount_paid)===0 && optionalZero([data.tip_amount])
      && base.serialVerified && noReceipt && data.is_split_payment_enabled!==true && data.is_retry_enabled!==true
      && single?.status==='rejected' && (single.currency==null||single.currency==='MXN') && deviceOf(single)===terminalSerial
      && clipCents(single.paid_amount)===expectedCents && optionalZero([data.paid_amount,data.captured_amount,data.amount_captured,data.amount_refunded,
        single.amount_paid,single.captured_amount,single.amount_captured,single.amount_refunded,single.tip_amount])) {
      return {...base,kind:'conflicting',reason:'contradictory_rejection',noCaptureSupportEvidence:{...identity,
        amount_cents:expectedCents,paid_cents:0,tip_cents:0,status,webhook_revision:webhookRevision,detail_paid_amount_cents:expectedCents}};
    }
    const zeroDetail=completeDetail && results?.every(row=>row && typeof row.status==='string'
      && ['canceled','rejected','declined'].includes(row.status.toLowerCase()) && clipCents(row.paid_amount)===0
      && optionalZero([row.amount_paid,row.captured_amount,row.amount_captured,row.tip_amount,row.amount_refunded]));
    // Late notices require complete detail and explicit summary serial; prior payment evidence is expected in that recheck.
    base.lateNoChargeEligible=!!zeroDetail && data.serial_number_pos===terminalSerial && noReceipt
      && data.is_split_payment_enabled!==true && data.is_retry_enabled!==true && optionalZero(summaryMoney);
    if (!noReceipt || data.is_split_payment_enabled===true || data.is_retry_enabled===true || !optionalZero(summaryMoney)
      || paymentEvidence || providerPaymentSeen) return {...base,kind:'conflicting',reason:'conflicting_amounts'};
    const evidence:CancellationEvidence={...identity,amount_cents:expectedCents,paid_cents:0,tip_cents:0,status,transaction:'',
      webhook_revision:webhookRevision,...(chipRejected ? {provider_rejection_code:chipReadRejection}: {})};
    if (zeroDetail) return {...base,kind:'canceled',reason:'verified_zero_detail',proof:'complete_zero_detail',evidence};
    if (sparse && chipRejected && data.is_split_payment_enabled===false) return {...base,kind:'canceled',reason:'sparse_chip',proof:'sparse_chip',evidence};
    if (sparse && (status==='CANCELED'||paused)) return {...base,kind:'canceled',reason:'sparse_before_card',proof:paused?'sparse_paused':'sparse_cancel',evidence};
    if (sparse) return {...base,kind:'canceled',reason:'sparse_support',proof:'sparse_support',evidence};
    return {...base,kind:'unsupported',reason:'unsupported_detail'};
  } catch { return {...base,kind:'conflicting',reason:'invalid_money'}; }
}
