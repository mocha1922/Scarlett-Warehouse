import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';

const code=stripTypeScriptTypes(readFileSync('src/liveTabs.ts','utf8').replace('export function','function'));
function tab(){
 const messages:any[]=[];
 let channel:any,acquire:any,expire:any;
 const share=runInNewContext(code+'\nshareRevisionStream',{
   BroadcastChannel:class {constructor(){channel=this} postMessage(data){messages.push(data)} close(){}},
   navigator:{locks:{request(_name,_options,fn){acquire=fn;return Promise.resolve()}}},
   AbortController,setTimeout(fn){expire=fn;},clearTimeout(){}
 });
 const received:any[]=[];
 let starts=0;
 const handle=share(()=>{starts++},r=>received.push(r));
 return {received,messages,handle,signal:data=>channel.onmessage({data}),expire:()=>expire(),acquire:()=>acquire(),starts:()=>starts};
}
test('followers ignore invalid or repeated messages and take over when leader leaves',async()=>{
 const t=tab();
 for(const msg of ['hello',-1,{},4,4,5]) t.signal(msg);
 assert.deepEqual(t.received,[4,5]);
 const held=t.acquire();
 assert.equal(t.starts(),1);
 t.handle.publish(6);t.signal('hello');
 assert.deepEqual(t.messages,['hello',6,6]);
 t.handle.close();await held;
});
test('missing leader falls back to a single private stream',async()=>{
 const t=tab();t.expire();t.expire();await t.acquire();
 assert.equal(t.starts(),1);t.handle.close();
});
test('closed tabs cannot reopen a stream from a delayed lock or timer',async()=>{
 const t=tab();t.handle.close();t.expire();await t.acquire();assert.equal(t.starts(),0);
});
