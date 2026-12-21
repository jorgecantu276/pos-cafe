import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classifyClipProviderEvidence, type ClipEvidenceContext} from '../lib/clip-provider-evidence';

const ctx:ClipEvidenceContext={requestId:'00000000-0000-4000-8000-000000000001',providerId:'pinpad-TEST1234',storedProviderId:'pinpad-TEST1234',terminalSerial:'TESTSERIAL',expectedCents:20500,webhookRevision:7};
const identity={pinpad_request_id:ctx.providerId,reference:`pos-${ctx.requestId}`,amount:'205.00',serial_number_pos:ctx.terminalSerial};
const tx={transaction_id:'00000000-0000-4000-8000-000000000002',status:'approved',currency:'MXN',amount:205,paid_amount:205,tip_amount:0,amount_refunded:0,device:{id:ctx.terminalSerial}};
const detail=(...rows:unknown[])=>({pages:{total:1,total_results:rows.length},results:rows});
const approve=(row:Record<string,unknown>=tx,changes:Record<string,unknown>={})=>({...identity,status:'APPROVED',amount_paid:'205.00',detail:detail(row),...changes});
const loyalty=(apply:unknown,amount:unknown,points:unknown)=>({card:{loyalty:{apply,amount,spent_points:points}}});
const check=(data:unknown,context=ctx)=>classifyClipProviderEvidence(data,context);

test('verified ordinary approval and explicit no-points variants expose exact redacted canonical amounts',()=>{
  for(const payment_method of [undefined,loyalty('false',0,0),loyalty(false,undefined,undefined),loyalty('not_allowed',0,0)]) {
    const result=check(approve({...tx,payment_method,private_card_data:'do-not-export'}));
    assert.equal(result.kind,'approved');
    assert.equal(result.cardCents,20500);assert.equal(result.loyaltyCents,0);
    assert.equal(result.evidence.transaction,tx.transaction_id);assert.equal(result.evidence.webhook_revision,7);
    assert.equal(result.evidence.transaction_paid_cents,undefined);assert.equal(result.evidence.loyalty_cents,undefined);
    assert.equal(result.readerProof,'serial_verified');assert.doesNotMatch(JSON.stringify(result),/private_card_data|do-not-export/);
  }
});

test('Dec 20 verified $205 approval preserves $58.91 card and $146.09 points without double-counting',()=>{
  const result=check(approve({...tx,paid_amount:58.91,payment_method:loyalty('true',146.09,100)}));
  assert.equal(result.kind,'approved');
  assert.equal(result.evidence.paid_cents,20500);assert.equal(result.evidence.transaction_paid_cents,5891);
  assert.equal(result.evidence.loyalty_cents,14609);assert.equal(result.cardCents,5891);assert.equal(result.loyaltyCents,14609);
});

test('unverified loyalty/card totals, tip, refund, transaction identity and pagination cannot prove a sale',()=>{
  for(const row of [
    {...tx,paid_amount:58.91,payment_method:loyalty('true',146.08,100)},
    {...tx,paid_amount:58.91,payment_method:loyalty(true,146.09,100)},
    {...tx,paid_amount:58.91,payment_method:loyalty('true',146.09,0)},
    {...tx,payment_method:loyalty('true',0,10)},
    {...tx,payment_method:loyalty('not_allowed',1,0)},
    {...tx,paid_amount:0,payment_method:loyalty('true',205,100)},
    {...tx,tip_amount:0.01},{...tx,amount_refunded:0.01},{...tx,transaction_id:'invalid'},
    {...tx,currency:'USD'},{...tx,device:{id:'OTHER'}}]) assert.notEqual(check(approve(row)).kind,'approved');
  const partial=check(approve(tx,{detail:{pages:{total:2,total_results:2},results:[tx]}}));
  assert.equal(partial.kind,'unsupported');assert.equal(partial.readerEnded,true);
  assert.equal(check(approve(tx,{detail:detail(tx,{...tx,transaction_id:'00000000-0000-4000-8000-000000000003'})})).kind,'unsupported');
});

test('RE-ISS01 contradictory detail releases reader independently but requires scoped no-capture review',()=>{
  const context={...ctx,expectedCents:13000};
  const data={...identity,amount:'130.00',status:'REJECTED',error:{code:'RE-ISS01'},amount_paid:'0.00',tip_amount:0,
    detail:detail({status:'rejected',paid_amount:130,currency:'MXN',device:{id:ctx.terminalSerial},amount_refunded:0})};
  const result=check(data,context);
  assert.equal(result.kind,'conflicting');assert.equal(result.paymentEvidence,true);assert.equal(result.readerEnded,true);
  assert.equal(result.noCaptureSupportEvidence?.detail_paid_amount_cents,13000);
  const captured=check({...data,detail:detail({...data.detail.results[0] as object,captured_amount:130})},context);
  assert.equal(captured.kind,'conflicting');
  if(captured.kind==='conflicting') assert.equal(captured.noCaptureSupportEvidence,undefined);
});

test('final summary cannot release or resolve an intent when detail contradicts device or metadata',()=>{
  for(const row of [{...tx,device:{id:'OTHER'}},{...tx,metadata:{pinpad_request_id:'pinpad-DIFFERENT'}}]) {
    const result=check(approve(row));
    assert.equal(result.matchesIntent,false);assert.equal(result.referenceMatched,true);
    assert.equal(result.paymentEvidence,true);assert.equal(result.readerEnded,false);assert.equal(result.kind,'conflicting');
  }
  const mismatched=check(approve(tx,{reference:'pos-other'}));
  assert.equal(mismatched.referenceMatched,false);assert.equal(mismatched.paymentEvidence,false);assert.equal(mismatched.readerEnded,false);
});

test('sparse cancellation and paused PinPad require operator confirmation; chip read rejection has its own proof',()=>{
  const base={...identity,serial_number_pos:null,amount_paid:null,is_split_payment_enabled:false};
  for(const [status,error,proof,readerEnded] of [
    ['CANCELED',undefined,'sparse_cancel',true],['REJECTED',{code:'TX-CANCELLED-BY-PAUSE'},'sparse_paused',true],
    ['REJECTED',{code:'CD-CHIP-CANNOT-READ'},'sparse_chip',false],['REJECTED',{code:'unknown'},'sparse_support',false]] as const) {
    const result=check({...base,status,error});
    assert.equal(result.kind,'canceled');
    assert.equal(result.proof,proof);assert.equal(result.readerEnded,readerEnded);assert.equal(result.lateNoChargeEligible,false);
  }
  const seen=check({...base,status:'CANCELED'},{...ctx,providerPaymentSeen:true});
  assert.equal(seen.kind,'conflicting');assert.equal(seen.readerEnded,false);
});

test('complete zero detail proves no charge; strict late recheck requires summary device',()=>{
  const row={status:'declined',paid_amount:0,device:{id:ctx.terminalSerial}};
  const data={...identity,status:'CANCELED',detail:detail(row)};
  const result=check(data);assert.equal(result.kind,'canceled');assert.equal(result.lateNoChargeEligible,true);
  assert.equal(check({...data,serial_number_pos:null}).lateNoChargeEligible,false);
  const seen=check(data,{...ctx,providerPaymentSeen:true});
  assert.equal(seen.kind,'conflicting');assert.equal(seen.lateNoChargeEligible,true);
});

test('chip full reversal with missing device remains verifiable only with exact linked complete evidence',()=>{
  const context={...ctx,expectedCents:9500};
  const row={...tx,status:'refunded',amount:95,paid_amount:95,amount_refunded:95,device:null,
    status_detail:{code:'RE-REF02'},metadata:{pinpad_request_id:ctx.providerId},payment_method:loyalty('not_allowed',0,0),
    refunds:[{type:'total',status:'refunded',reversal_initiator:'CD',amount:95}]};
  const data={...identity,serial_number_pos:null,status:'REJECTED',amount:'95.00',amount_paid:0,detail:detail(row)};
  const result=check(data,context);
  assert.equal(result.kind,'refunded');
  assert.equal(result.evidence.refunded_cents,9500);assert.equal(result.evidence.provider_reversal_code,'RE-REF02');
  assert.equal(result.readerProof,'linked_detail');
  assert.notEqual(check({...data,detail:detail({...row,metadata:{pinpad_request_id:'pinpad-OTHER'}})},context).kind,'refunded');
  assert.notEqual(check({...data,detail:detail({...row,refunds:[{...row.refunds[0],amount:94.99}]})},context).kind,'refunded');
});

test('a declared full refund is separate from approval; partial or mixed-loyalty refunds remain unresolved',()=>{
  const data={...identity,status:'REFUNDED',amount_paid:'205.00',amount_refunded:'205.00',
    detail:detail({...tx,status:'refunded',amount_refunded:205})};
  const result=check(data);
  assert.equal(result.kind,'refunded');assert.equal(result.evidence.refunded_cents,20500);
  assert.notEqual(check({...data,detail:detail({...tx,status:'refunded',amount_refunded:204.99})}).kind,'refunded');
  assert.notEqual(check({...data,detail:detail({...tx,status:'refunded',amount_refunded:205,payment_method:loyalty('true',50,100)})}).kind,'refunded');
});

test('pending and unsupported statuses keep sale and reader fenced, preserving only conservative money signal',()=>{
  const pending=check({...identity,status:'IN_PROCESS',amount_paid:1,detail:undefined});
  assert.equal(pending.kind,'pending');assert.equal(pending.readerEnded,false);assert.equal(pending.paymentEvidence,true);
  const unexpected=check({...identity,status:'raw_unknown',amount_paid:'x',detail:undefined});
  assert.equal(unexpected.kind,'unsupported');assert.equal(unexpected.readerEnded,false);assert.equal(unexpected.status,null);
  assert.doesNotMatch(JSON.stringify(unexpected),/raw_unknown/);
  assert.equal(check(null).kind,'unsupported');assert.equal(check('malformed').kind,'unsupported');
});
