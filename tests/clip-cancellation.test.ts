import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ClipGateway } from '../lib/clip-server';

const config = { enabled: false, tokenReady: true, token: 'SYNTHETIC_TEST_TOKEN', serial: 'TESTSERIAL', webhook: 'https://test.invalid/hook' };

function cancellation(change: Record<string, unknown> = {}, attached = true, responseStatus = 200, total = 50) {
  const request = randomUUID(), actor = randomUUID(), provider = `pinpad-${randomUUID()}`;
  const payment = { request_id: request, actor_id: actor, state: attached ? 'pending' : 'dispatching',
    terminal_serial: config.serial, provider_id: attached ? provider : null, webhook_key: randomUUID(),
    quote: { total }, hints: [provider], result: null, evidence: null as unknown,
    parked_at:null as string|null,reader_released_at:null as string|null };
  const settlements: Record<string, unknown>[] = [];
  let posts = 0;
  const db = { rpc: async (name: string, args: Record<string, unknown>) => {
    assert.equal(args.p_request, request);
    assert.equal(args.p_actor, actor);
    if ((name === 'pos_clip_lookup' || name === 'pos_clip_note_provider_payment')) return { data: true, error: null };
    if (name === 'pos_clip_get') return { data: structuredClone(payment), error: null };
    assert.equal(args.p_provider, provider);
    if (name === 'pos_clip_attach') { payment.provider_id = provider; payment.state = 'pending'; }
    else if (name === 'pos_clip_record_observation') {
      const facts=args.p_observation as Record<string,unknown>;
      if (facts.payment_seen) payment.evidence={...(payment.evidence as object|null),provider_payment_seen:true};
      if (facts.reader_ended && payment.parked_at && !payment.reader_released_at) payment.reader_released_at=new Date().toISOString();
      return {data:true,error:null};
    }
    else if (name === 'pos_clip_release_reader') {
      assert.equal(args.p_serial,config.serial);
      payment.reader_released_at=new Date().toISOString();
    }
    else if (name === 'pos_clip_settle_checked') {
      settlements.push(args);
      assert.equal(args.p_outcome, 'failed');
      payment.state = 'failed';
      payment.evidence = args.p_evidence;
    } else assert.fail(`Unexpected RPC ${name}`);
    return { data: null, error: null };
  } } as unknown as Pick<SupabaseClient, 'rpc'>;
  const providerFetch: typeof fetch = async (url, init) => {
    if (init?.method === 'POST') { posts++; assert.fail('Recovery must never create another provider payment'); }
    assert.equal(String(url), `https://api.payclip.io/f2f/pinpad/v1/payment?pinpadRequestId=${provider}`);
    assert.equal(new Headers(init?.headers).get('Authorization'), `Basic ${config.token}`);
    assert.equal(init?.cache, 'no-store');
    return Response.json({ pinpad_request_id: provider, reference: `pos-${request}`, amount: total.toFixed(2), status: 'CANCELED',
      detail: { pages: { total: 0, total_results: 0 }, results: [] }, ...change }, { status: responseStatus });
  };
  return { request, actor, provider, payment, settlements, get posts() { return posts; },
    gateway: new ClipGateway(db, config, providerFetch) };
}

test('authenticated canceled/rejected requests may omit totals only with complete non-paid detail', async t => {
  for (const status of ['CANCELED', 'REJECTED']) {
    for (const totals of [{}, { amount_paid: null, tip_amount: null }, { amount_paid: '0.00', tip_amount: '0.00' }, { amount_paid: 0, tip_amount: 0 }]) {
      await t.test(`${status}: ${JSON.stringify(totals)}`, async () => {
        const h = cancellation({ status, ...totals });
        const result = await h.gateway.status(h.request, h.actor);
        assert.equal(result.state, status === 'CANCELED' ? 'canceled' : 'failed');
        assert.equal(h.settlements.length, 1);
        assert.deepEqual(h.settlements[0].p_evidence, { reference: `pos-${h.request}`, amount_cents: 5000,
          paid_cents: 0, tip_cents: 0, currency: 'MXN', device: config.serial, status, transaction: '',webhook_revision:0 });
        await h.gateway.start(h.request, h.actor);
        assert.equal(h.settlements.length, 1);
        assert.equal(h.posts, 0);
      });
    }
  }
});

test('a sparse Clip cancellation requires an explicit confirmation that the card was never presented', async () => {
  const h = cancellation({ detail: undefined });
  assert.equal((await h.gateway.status(h.request, h.actor)).state, 'canceled_before_card_review');
  assert.equal(h.settlements.length, 0);
  assert.equal((await h.gateway.status(h.request, h.actor, undefined, true)).state, 'canceled');
  assert.equal((h.settlements[0].p_evidence as Record<string,unknown>).confirmation_source, 'operator_confirmed_before_card');
  assert.equal((await h.gateway.status(h.request, h.actor, undefined, true)).state, 'canceled');
  assert.equal(h.settlements.length, 1);
  assert.equal(h.posts, 0);
});

test('Nov 21 $35 and Dec 6 $25 cancellation and $225 pause release the parked reader before the financial review', async () => {
  for (const [total,status,error] of [[35,'CANCELED',undefined],[25,'CANCELED',undefined],
    [225,'REJECTED',{code:'TX-CANCELLED-BY-PAUSE'}]] as const) {
    const h=cancellation({status,error,detail:undefined},true,200,total);
    h.payment.parked_at='2026-12-17';
    assert.equal((await h.gateway.status(h.request,h.actor)).state,'canceled_before_card_review');
    assert.ok(h.payment.reader_released_at);
    assert.equal(h.payment.state,'pending');
    assert.equal(h.settlements.length,0);
    assert.equal((await h.gateway.status(h.request,h.actor,undefined,true)).state,status==='CANCELED'?'canceled':'failed');
    assert.equal(h.settlements.length,1);
    assert.equal(h.posts,0);

    for (const conflict of [{reference:'other'},{status:'PENDING'},{amount_paid:1},{is_retry_enabled:true}]) {
      const other=cancellation({status,error,detail:undefined,...conflict},true,200,total);
      other.payment.parked_at='2026-12-17';
      await other.gateway.status(other.request,other.actor);
      assert.equal(other.payment.reader_released_at,null);
      assert.equal(other.settlements.length,0);
    }
  }
});

const sparseChipRejection = {
  status:'REJECTED',error:{code:'CD-CHIP-CANNOT-READ'},is_split_payment_enabled:false,detail:undefined,
};

test('the observed paused PinPad rejection requires an explicit before-card confirmation', async () => {
  const paused = {status:'REJECTED',error:{code:'TX-CANCELLED-BY-PAUSE'},detail:undefined};
  const h = cancellation(paused);
  assert.equal((await h.gateway.status(h.request,h.actor)).state,'canceled_before_card_review');
  assert.equal(h.settlements.length,0);
  assert.equal((await h.gateway.status(h.request,h.actor,undefined,true)).state,'failed');
  const evidence = h.settlements[0].p_evidence as Record<string,unknown>;
  assert.equal(evidence.confirmation_source,'operator_confirmed_before_card');
  assert.equal(evidence.provider_rejection_code,'TX-CANCELLED-BY-PAUSE');
  assert.equal(h.posts,0);
  for (const contradiction of [{paid_amount:50},{is_split_payment_enabled:true},{receipt_number:'receipt'}]) {
    const conflict = cancellation({...paused,...contradiction});
    assert.equal((await conflict.gateway.status(conflict.request,conflict.actor,undefined,true)).state,'review');
    assert.equal(conflict.settlements.length,0);
  }
});

test('the exact non-split chip rejection closes the original attempt without another provider charge', async () => {
  const h = cancellation(sparseChipRejection,true,200,310);
  const result = await h.gateway.status(h.request,h.actor);
  assert.equal(result.state,'failed');
  assert.equal(result.failureReason,'chip_unreadable');
  assert.deepEqual(h.settlements[0].p_evidence,{
    reference:`pos-${h.request}`,amount_cents:31000,paid_cents:0,tip_cents:0,currency:'MXN',device:config.serial,
    status:'REJECTED',transaction:'',webhook_revision:0,provider_rejection_code:'CD-CHIP-CANNOT-READ',confirmation_source:'pinpad_single_intent_chip_read_rejection',
  });
  assert.deepEqual(await h.gateway.start(h.request,h.actor),result);
  assert.equal(h.settlements.length,1);
  assert.equal(h.posts,0);
});

test('unknown or conflicting chip failures stay on the original attempt without offering a manual charge', async () => {
  for (const change of [{error:{code:'RE-UNKNOWN'}},{error:undefined},{status:'PENDING'},
    {pinpad_request_id:`pinpad-${randomUUID()}`},{reference:'other'},{amount:'49.00'},{serial_number_pos:'OTHER'},
    {is_split_payment_enabled:true},{is_split_payment_enabled:undefined},{is_retry_enabled:true},
    {amount_paid:'1.00'},{paid_amount:1},{captured_amount:1},{amount_captured:1},{amount_refunded:1},{tip_amount:1},
    {transaction_id:randomUUID()},{receipt_no:'other-receipt'},{detail:{results:[{status:'approved',paid_amount:50}]}}]) {
    const h=cancellation({...sparseChipRejection,...change});
    const result=await h.gateway.status(h.request,h.actor);
    assert.equal(result.requestId,h.request);
    assert.equal(result.failureReason,undefined);
    assert.equal(h.payment.state,'pending');
    assert.equal(h.settlements.length,0);
    assert.equal(h.posts,0);
  }
});

test('the before-card confirmation cannot override a changed or contradictory Clip response', async () => {
  for (const change of [{status:'PENDING'}, {status:'APPROVED'}, {status:'REJECTED'}, {amount_paid:'1.00'},
    {captured_amount:1}, {amount_refunded:1}, {receipt_no:'example'}, {transaction_id:randomUUID()},
    {serial_number_pos:'ANOTHERREADER'}, {detail:{results:[]}}]) {
    const h = cancellation({detail:undefined,...change});
    const result = await h.gateway.status(h.request, h.actor, undefined, true);
    assert.notEqual(result.state, 'canceled');
    assert.notEqual(result.state, 'canceled_before_card_review');
    assert.equal(h.settlements.length, 0);
    assert.equal(h.posts, 0);
  }
});

test('canceled identity, money and detail contradictions keep the original pending request', async t => {
  const cases: Record<string, unknown>[] = [
    { pinpad_request_id: `pinpad-${randomUUID()}` }, { reference: 'pos-another-request' }, { amount: '49.00' },
    { serial_number_pos: 'ANOTHERREADER' }, { captured_amount: 1 }, { amount_refunded: 1 },
    { paid_amount: '0.01' }, { amount_captured: '0.01' },
    { amount_paid: '0.01' }, { tip_amount: '0.01' }, { amount_paid: '' }, { tip_amount: 'not-money' },
    { amount_paid: {} }, { status: 'PENDING' }, { status: ['CANCELED'] },
    { detail: { pages: { total: 2, total_results: 0 }, results: [] } },
    { detail: null }, { detail: { pages: { total_results: 1 }, results: [] } },
    { detail: { pages: { total_results: 0 } } },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'approved', paid_amount: 0 }] } },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'rejected', paid_amount: 50 }] } },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'rejected' }] } },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'APPROVED', paid_amount: 0 }] } },
    { detail: { pages: { total_results: 1 }, results: [{ paid_amount: 0 }] } },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'unknown', paid_amount: 0 }] } },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'rejected', paid_amount: 0, tip_amount: 1 }] } },
    { detail: { pages: { total: 1, total_results: 1 }, results: [{ status: 'rejected', paid_amount: 0, captured_amount: 50 }] } },
    { detail: { pages: { total: 1, total_results: 1 }, results: [{ status: 'rejected', paid_amount: 0, amount_captured: 50 }] } },
    { detail: { pages: { total: 1, total_results: 1 }, results: [{ status: 'rejected', paid_amount: 0, amount_paid: 50 }] } },
    { transaction_id: randomUUID() }, { receipt_no: 'receipt' }, { is_retry_enabled: true }, { is_split_payment_enabled: true },
    { detail: { pages: { total_results: 1 }, results: [{ status: 'rejected', paid_amount: 0, amount_refunded: 50 }] } },
  ];
  for (const change of cases) await t.test(JSON.stringify(change), async () => {
    const h = cancellation(change);
    const result = await h.gateway.start(h.request, h.actor);
    assert.equal(result.requestId, h.request);
    assert.notEqual(result.state, 'failed');
    assert.notEqual(result.state, 'completed');
    assert.equal(h.payment.state, 'pending');
    assert.equal(h.settlements.length, 0);
    assert.equal(h.posts, 0);
  });
});

test('explicit non-paid transaction detail accepts string-valued zero without accepting an unknown status', async () => {
  for (const status of ['canceled', 'rejected', 'declined']) {
    const h = cancellation({ detail: { pages: { total: 1, total_results: 1 },
      results: [{ status, paid_amount: '0.00', tip_amount: '0.00', amount_refunded: '0.00' }] } });
    assert.equal((await h.gateway.status(h.request, h.actor)).state, 'canceled');
    assert.equal(h.settlements.length, 1);
  }
});

test('an approved payment still requires a paid total and rejects an invalid summary tip', async t => {
  for (const status of ['APPROVED', 'COMPLETED']) {
    for (const totals of [{}, { amount_paid: null, tip_amount: null }, { amount_paid: '50.00', tip_amount: '' }, { tip_amount: '0.00' }]) {
      await t.test(`${status}: ${JSON.stringify(totals)}`, async () => {
        const h = cancellation({ status, ...totals, detail: { pages: { total: 1, total_results: 1 },
          results: [{ transaction_id: randomUUID(), status: 'approved', currency: 'MXN', amount: 50,
            paid_amount: 50, tip_amount: 0, amount_refunded: 0, device: { id: config.serial } }] } });
        assert.notEqual((await h.gateway.status(h.request, h.actor)).state, 'completed');
        assert.equal(h.settlements.length, 0);
        assert.equal(h.payment.state, 'pending');
      });
    }
  }
});

test('an unbound callback hint is attached only after matching authenticated cancellation lookup', async () => {
  const h = cancellation({}, false);
  assert.equal((await h.gateway.status(h.request, h.actor)).state, 'canceled');
  assert.equal(h.payment.provider_id, h.provider);
  assert.equal(h.settlements.length, 1);
  const wrong = cancellation({ reference: 'other' }, false);
  await wrong.gateway.status(wrong.request, wrong.actor);
  assert.equal(wrong.payment.provider_id, null);
  assert.equal(wrong.settlements.length, 0);
});

test('non-success provider responses cannot release a canceled-looking request', async () => {
  const h = cancellation({}, true, 403);
  assert.notEqual((await h.gateway.status(h.request, h.actor)).state, 'failed');
  assert.equal(h.settlements.length, 0);
  assert.equal(h.posts, 0);
});
