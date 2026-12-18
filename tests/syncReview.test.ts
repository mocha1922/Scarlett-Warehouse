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
        syncLoopActive:true,appState:{appAuthStatusCache:{authenticated:true},appAuthEmail:'a',sharedSyncState:state},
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
