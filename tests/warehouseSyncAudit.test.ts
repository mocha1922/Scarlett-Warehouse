import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { applyClientSnapshotDelta, clientDeltaRecordKey, computeClientSnapshotDelta, stableStringify } from '../src/app/core/warehouseDelta.ts';
import { normSku } from '../src/app/utils/format.ts';

// Load the pure conflict rule without starting the browser registry.
const registry = readFileSync(new URL('../src/app/core/warehouseRegistry.ts', import.meta.url), 'utf8');
const rule = registry.slice(registry.indexOf('export function findWarehouseSyncConflict'), registry.indexOf('export function scheduleSharedSyncRetry'));
const conflict = new Function('computeClientSnapshotDelta', 'clientDeltaRecordKey', 'stableStringify', 'normSku',
  stripTypeScriptTypes(rule.replace('export function', 'function')) + '\nreturn findWarehouseSyncConflict')(
  computeClientSnapshotDelta, clientDeltaRecordKey, stableStringify, normSku);

const meta = [{id:'gp1', nama:'GP1'}];
const snapshot = (rows = {}) => ({warehousesMeta:meta, warehouses:{gp1:{...rows}}});
const receipt = {id:'in1', sku:'123', barcode:'123', lok:'R1', qty:20};
const outbound = {...receipt,id:'out1',qty:10};
const adjustment = {...outbound,id:'dcc1',ket:'Adjustment DCC 2026-12-17'};
const empty = snapshot();

for (const [name,data] of Object.entries({
  'Barang Masuk': {masuk:[receipt]},
  'Barang Keluar': {keluar:[outbound]},
  'Stock Opname': {keluar:[adjustment],cycleCounts:[{id:'cc_1',items:[{id:'count1',stokFisik:90}]}]},
  'Master Lokasi': {lokasi:['R1']},
})) {
  test(name + ' reaches another replica by delta', () => {
    const delta = computeClientSnapshotDelta(empty,snapshot(data));
    const received = applyClientSnapshotDelta(empty.warehousesMeta,empty.warehouses,delta);
    for (const [collection,items] of Object.entries(data)) assert.deepEqual(received.warehouses.gp1[collection],items);
  });
}

test('same record edited on both devices requires reconciliation', () => {
  assert.ok(conflict(snapshot({masuk:[receipt]}),snapshot({masuk:[{...receipt,qty:30}]}),snapshot({masuk:[{...receipt,qty:40}]})));
});

test('different transactions on one SKU can proceed independently', () => {
  assert.equal(conflict(empty,snapshot({masuk:[receipt]}),snapshot({keluar:[outbound]})),null);
});

test('stale count adjustment conflicts with a remote movement on the SKU', () => {
  assert.ok(conflict(empty,snapshot({keluar:[adjustment]}),snapshot({masuk:[receipt]})));
});

test('replay of the same delta does not duplicate a transaction', () => {
  const delta = computeClientSnapshotDelta(empty,snapshot({masuk:[receipt]}));
  const first = applyClientSnapshotDelta(empty.warehousesMeta,empty.warehouses,delta);
  const second = applyClientSnapshotDelta(first.warehousesMeta,first.warehouses,delta);
  assert.deepEqual(second.warehouses.gp1.masuk,[receipt]);
  assert.equal(conflict(empty,snapshot({masuk:[receipt]}),snapshot({masuk:[receipt]})),null);
});

for (const size of [1000,10000]) {
  test(size + ' SKU, one changed record produces one upsert', () => {
    const master = Array.from({length:size},(_,i)=>({sku:String(i),barcode:String(i),nama:'SKU '+i}));
    const before = snapshot({master});
    const after = snapshot({master:master.map((item,i)=>i===0?{...item,nama:'Updated'}:item)});
    const delta = computeClientSnapshotDelta(before,after);
    assert.equal(delta.warehouses.gp1.collections.master.upserts.length,1);
    console.log(JSON.stringify({sku:size,fullBytes:Buffer.byteLength(JSON.stringify(after)),deltaBytes:Buffer.byteLength(JSON.stringify(delta))}));
  });
}

function recreateDevice(state, online, push, getState) {
  const start = registry.indexOf('export async function pullSharedWarehouseState');
  const end = registry.indexOf('\nexport ', start + 1);
  const pullSource = stripTypeScriptTypes(registry.slice(start,end).replace('export async function','async function'));
  const cloud = {warehouse:{getState}};
  const noop = () => {};
  const deps = {
    appState:{sharedSyncState:state,appAuthStatusCache:{authenticated:true}}, window:{__sgpCloud:cloud},
    navigator:{onLine:online}, waitForCloudBridge:async()=>cloud, pushSharedWarehouseState:push,
    refreshRealtimeSubscription:noop,scheduleNextPoll:noop,drainRealtimeUpdate:noop,
    updateSyncButtonUI:noop,scheduleSharedSyncPush:noop,showToast:noop,
    adaptivePollDelayMs:30000,POLL_MAX_MS:60000,POLL_STEP_MS:15000,pausedConflict:false,
  };
  return new Function(...Object.keys(deps),pullSource+'\nreturn pullSharedWarehouseState')(...Object.values(deps));
}

test('offline queue remains pending and is sent before reading on reconnect', async () => {
  const state={revision:5,lastSyncedSnapshot:empty,initialCloudLoaded:false,pending:true};
  const calls: string[]=[];
  const push=async()=>{calls.push('send');state.pending=false;};
  const read=async()=>{calls.push('read');return {changed:false,revision:6};};
  await recreateDevice(state,false,push,read)(true);
  assert.deepEqual(calls,[]);
  assert.equal(state.pending,true);
  await recreateDevice(state,true,push,read)(true);
  assert.deepEqual(calls,['send','read']);
  assert.equal(state.revision,6);
});

test('reloading with a rejected queued write does not load over local data', async () => {
  const state={revision:5,lastSyncedSnapshot:empty,initialCloudLoaded:false,pending:true};
  let reads=0;
  await recreateDevice(state,true,async()=>{},async()=>{reads++;})(true);
  assert.equal(reads,0);
  assert.equal(state.pending,true);
});

test('large batch remains consistent when replayed by a replica', () => {
  const master=Array.from({length:10000},(_,i)=>({sku:String(i),barcode:String(i),nama:'SKU '+i}));
  const delta=computeClientSnapshotDelta(empty,snapshot({master}));
  const first=applyClientSnapshotDelta(meta,empty.warehouses,delta);
  const second=applyClientSnapshotDelta(first.warehousesMeta,first.warehouses,delta);
  assert.equal(second.warehouses.gp1.master.length,master.length);
});
