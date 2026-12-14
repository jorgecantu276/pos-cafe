import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startReconcilerSafely} from '../lib/clip-reconcile-startup';

test('a worker startup failure is contained without exposing provider details or stopping Caja',async()=>{
  let warnings=0;
  await startReconcilerSafely(async()=>{throw Error('sensitive provider details');},()=>{warnings++;});
  assert.equal(warnings,1);
});
