import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

const auth = readFileSync('src/app/ui/authGate.ts','utf8');
const source = auth.slice(auth.indexOf('export function setAuthUnlockedState'), auth.indexOf('export async function logoutAppSession')).replace('export function','function');
for (const role of ['stockkeeper','admin','super_admin']) {
  for (const freshLogin of [false,true]) {
    test(role + (freshLogin ? ' login' : ' restored session') + ' starts one scheduler', () => {
      let starts = 0;
      const noop = () => {};
      const ctx = {
        appState: { appAuthStatusCache:{authenticated:true}, sharedSyncState:{storageMode:'postgres'},
          W:{user:'Staff'}, currentTab:'stok' },
        document:{body:{classList:{remove:noop}}}, byId:noop, normalizeAppRole:()=>role,
        getAllowedTabsForRole:()=>['stok'], defaultTabForRole:()=> 'stok', getEffectiveRole:()=>role,
        renderApp:noop, refreshPinStatus:noop, updateSyncStatusUI:noop,
        isSharedSyncLoopActive:()=>starts>0, startSharedSyncLoop:()=>{starts++;},
      };
      const unlock = runInNewContext(stripTypeScriptTypes(source)+'\nsetAuthUnlockedState',ctx);
      unlock(true,'staff@example.test',role,{freshLogin,storageMode:'postgres'});
      assert.equal(starts,1);
      unlock(true,'staff@example.test',role,{storageMode:'postgres'});
      assert.equal(starts,1);
    });
  }
}
