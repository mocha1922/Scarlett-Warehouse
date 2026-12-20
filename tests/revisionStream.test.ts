import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
const source=readFileSync('api/_revisionStream.ts','utf8');
const code=stripTypeScriptTypes(source.slice(source.indexOf('const subscribers')).replace('export async function','async function'));
test('concurrent handshakes share a metadata read without missing a commit',async()=>{
 let client:any,reads=0,ends=0;
 class Client extends EventEmitter {
  constructor(){super();client=this;}
  async connect(){} async query(){} async end(){ends++}
 }
 class Response extends EventEmitter {
   data:string[]=[];
   set(){} write(value:string){this.data.push(value);return true}
   end(){this.emit('finish')}
 }
 const stream=runInNewContext(code+'\nstreamRevisions',{directDatabaseUrl:()=>true,Client,setTimeout,clearTimeout,setInterval,clearInterval});
 const a=new Response(),b=new Response(),c=new Response();
 let resolve:any;
 const current=()=>{reads++;return new Promise(done=>{resolve=done})};
 const tick=()=>new Promise(done=>setImmediate(done));
 const one=stream(a,current);
 await tick();
 client.emit('notification',{payload:'42'});
 const two=stream(b,current);
 await tick();
 resolve(41);await tick();
 const three=stream(c,async()=>{reads++;return 43});
 await tick();
 for(const r of [a,b,c]) r.end();
 await Promise.all([one,two,three]);
 assert.equal(reads,2);
 assert.equal(b.data.at(-1),'data: 42\n\n');
 assert.equal(c.data.at(-1),'data: 43\n\n');
 assert.equal(ends,1);
});
