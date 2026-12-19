import {partitionRejected} from '../src/app/core/directSync.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import {reviewPrefix,saveReviewDraft} from '../src/app/core/syncReview.ts';
import {computeClientSnapshotDelta,stableStringify} from '../src/app/core/warehouseDelta.ts';

const file = readFileSync('src/app/core/warehouseRegistry.ts','utf8');
const fn = stripTypeScriptTypes(file.slice(file.indexOf('function isolateRejectedBatch'),file.indexOf('function pauseWarehouseConflict')));
for (const role of ['stockkeeper','admin','super_admin']) {
  for (const mode of ['ok','full','unreadable']) {
    test(role + ' rejected edit with storage ' + mode, () => {
      const snap = qty => ({warehousesMeta:[{id:'gp1',nama:'A'}],warehouses:{gp1:{masuk:[{id:'one',qty}]}}});
      const state:any = {pending:true,storageMode:'postgres',revision:41,lastSyncedSnapshot:snap(100)};
      const saved = new Map();
      let shown = snap(120);
      const context:any = {
        partitionRejected,syncLoopActive:true,appState:{appAuthStatusCache:{authenticated:true},appAuthEmail:'a',sharedSyncState:state},
        getEffectiveRole:()=>role,buildHydratedSnapshotFromLocal:()=>shown,computeClientSnapshotDelta,stableStringify,
        reviewPrefix,saveReviewDraft,localStorage:{
          setItem(k,v){if(mode==='full') throw Error('quota');saved.set(k,v);},
          getItem(k){return mode==='unreadable'?null:saved.get(k);}
        },
        applySharedStateLocally(remote){shown=remote;state.snapshot=remote;state.revision=remote.revision;},
        conflictPaused:true,reviewRevision:0,realtimePending:false,saveSyncPersistence(){},triggerRenderOrDefer(){},showToast(){}
      };
      const isolate=runInNewContext(fn+'\nisolateRejectedBatch',context);
      const remote = {...snap(90),revision:42};
      assert.equal(isolate('conflict',remote,'other',role),false);
      assert.equal(isolate('conflict',remote,'a',role),mode==='ok');
      assert.equal(state.pending,mode!=='ok');
      assert.equal(shown.warehouses.gp1.masuk[0].qty,mode==='ok'?90:120);
      if(mode==='ok'){
        assert.equal(JSON.parse([...saved.values()][0]).delta.warehouses.gp1.collections.masuk.upserts[0].qty,120);
        assert.equal(context.realtimePending,true);
        assert.equal(context.conflictPaused,false);
      }
    });
  }
}
import {applyClientSnapshotDelta} from '../src/app/core/warehouseDelta.ts';
test('ordinary new movements bypass draft storage and retry against the latest revision',()=>{
 const row={id:'stable',qty:5,sku:'A',tgl:'2026-12-19',lok:'X'};
 const snap=rows=>({warehousesMeta:[{id:'gp1',nama:'A'}],warehouses:{gp1:{masuk:rows}}});
 const state:any={pending:true,storageMode:'postgres',revision:1,lastSyncedSnapshot:snap([])};
 let writes=0,shown=snap([row]);
 const context:any={partitionRejected,applyClientSnapshotDelta,cloneJsonSafe:structuredClone,syncLoopActive:true,
   appState:{appAuthStatusCache:{authenticated:true},appAuthEmail:'a',sharedSyncState:state},
   getEffectiveRole:()=>'stockkeeper',buildHydratedSnapshotFromLocal:()=>shown,computeClientSnapshotDelta,stableStringify,
   saveReviewDraft(){writes++;return false},reviewPrefix,localStorage:{},
   applySharedStateLocally(remote){shown=remote;state.snapshot=remote;state.revision=remote.revision;},
   conflictPaused:false,reviewRevision:0,realtimePending:false,saveSyncPersistence(){},triggerRenderOrDefer(){},showToast(){}};
 const isolate=runInNewContext(fn+'\nisolateRejectedBatch',context);
 const other={...row,id:'other'};
 assert.equal(isolate('Perubahan bersamaan di gp1',{...snap([other]),revision:2},'a','stockkeeper'),true);
 assert.equal(writes,0);
 assert.equal(state.pending && state.dirty,true);
 assert.equal(state.revision,2);
 assert.deepEqual(state.lastSyncedSnapshot.warehouses.gp1.masuk,[other]);
 assert.deepEqual(shown.warehouses.gp1.masuk.map(r=>r.id).sort(),['other','stable']);
});
