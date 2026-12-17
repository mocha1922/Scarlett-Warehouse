import test from 'node:test';
import assert from 'node:assert/strict';
import { independentChanges, computeClientSnapshotDelta, applyClientSnapshotDelta } from '../src/app/core/warehouseDelta.ts';
import { isWarehouseLiveConnected, onWarehouseLiveRevision, setWarehouseLiveToken } from '../src/warehouseLive.ts';
import { directDatabaseUrl } from '../api/_postgres.ts';

test('new receipt remains visible without acknowledging a disputed quantity', () => {
  const snapshot = (qty: number) => ({warehousesMeta: [{id:'a',nama:'A'}], warehouses:{a:{masuk:[{id:'1', qty}]}}});
  const base = snapshot(100);
  const local = snapshot(120);
  const delta = {warehouses:{a:{collections:{masuk:{upserts:[{id:'1',qty:90},{id:'2',qty:5}]}}}}};
  const update = independentChanges(base,local,delta)!;
  const shown = applyClientSnapshotDelta(local.warehousesMeta,local.warehouses,update.safe);
  assert.deepEqual(computeClientSnapshotDelta(update.nextBase, shown),computeClientSnapshotDelta(base, local));
  assert.deepEqual((shown.warehouses.a.masuk as any[]).map(r=>r.qty).sort(),[120,5]);
  assert.deepEqual((update.nextBase.warehouses.a.masuk as any[]).map(r=>r.qty).sort(),[100,5]);
  assert.equal(independentChanges(base,local,{removedWarehouses:['a']}),null);
  Object.assign(local.warehouses.a.masuk[0],{ket:'Adjustment DCC 2026-12-17'});
  assert.deepEqual(independentChanges(base,local,delta)?.safe.warehouses,{});
});

test('Neon pooled URL yields matching direct listener host, unrelated hosts untouched', () => {
  const old = process.env;
  try {
    process.env = {DATABASE_URL:'postgresql://test@ep-sample-123-pooler.region.aws.neon.tech/db?sslmode=require&pgbouncer=true'};
    assert.equal(directDatabaseUrl(),'postgresql://test@ep-sample-123.region.aws.neon.tech/db?sslmode=require');
    process.env.DATABASE_URL = 'postgres://example.test/db';
    assert.equal(directDatabaseUrl(),undefined);
  } finally {process.env = old;}
});

test('live requires a revision, survives idle foreground and recovers from stalled stream or offline', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const streams: Stream[] = [];
  class Stream extends EventTarget {
    readyState=1;
    onmessage?: (e: {data:string})=>void;
    constructor(){super(); streams.push(this);}
    close(){this.readyState=2;}
  }
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), {hidden:false});
  const nav = {onLine:true};
  const globals = {window:win, document:doc, navigator:nav, EventSource:Stream};
  for (const [key,value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(old) Object.defineProperty(globalThis,key,old); else Reflect.deleteProperty(globalThis,key);});
  }
  const received:number[]=[];
  try {
    onWarehouseLiveRevision(r=>received.push(r));
    setWarehouseLiveToken('pg-test');
    assert.equal(isWarehouseLiveConnected(),false);
    streams[0].onmessage!({data:'10'});
    for(let i=0;i<20;i++){
      t.mock.timers.tick(20000);
      streams[0].dispatchEvent(new Event('heartbeat'));
    }
    assert.equal(isWarehouseLiveConnected(),true);
    t.mock.timers.tick(56000);
    assert.equal(isWarehouseLiveConnected(),false);
    t.mock.timers.tick(8000);
    assert.equal(streams.length,2);
    doc.hidden=true; doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(streams[1].readyState,2);
    doc.hidden=false; doc.dispatchEvent(new Event('visibilitychange'));
    nav.onLine=false; win.dispatchEvent(new Event('offline'));
    t.mock.timers.tick(120000);
    assert.equal(streams.length,3);
    nav.onLine=true; win.dispatchEvent(new Event('online'));
    streams[0].onmessage!({data:'11'});
    streams[3].onmessage!({data:'12'});
    assert.deepEqual(received,[10,12]);
  } finally {onWarehouseLiveRevision(null);}
});
