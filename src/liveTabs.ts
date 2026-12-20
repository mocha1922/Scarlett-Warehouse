// Share revision numbers only. Every tab still reads its own authenticated delta.
export function shareRevisionStream(start:()=>void, receive:(revision:number|null)=>void) {
  if (typeof BroadcastChannel==='undefined' || !navigator.locks?.request) return null;
  const name='scarlett:pg-live:v1';
  const channel=new BroadcastChannel(name);
  const controller=new AbortController();
  let stopped=false, leader=false, solo=false;
  let latest:number|null=null;
  let release:(()=>void)|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;

  function standalone(){
    if(stopped || leader || solo) return;
    solo=true;
    clearTimeout(timer);
    controller.abort();
    channel.close();
    receive(null);
    start();
  }

  function expectSignal(ms:number){
    clearTimeout(timer);
    timer=setTimeout(standalone,ms);
  }

  function publish(revision:number|null){
    if(!leader || stopped) return;
    latest=revision;
    if(revision!==null) channel.postMessage(revision);
  }

  channel.onmessage=({data})=>{
    if(stopped || solo) return;
    if(leader){
      if(data==='hello' && latest!==null) channel.postMessage(latest);
      return;
    }
    if(!Number.isSafeInteger(data) || data<0) return;
    expectSignal(45000);
    if(data!==latest){
      latest=data;
      receive(data);
    }
  };
  expectSignal(3500);
  channel.postMessage('hello');
  void navigator.locks.request(name,{signal:controller.signal},async()=>{
    if(stopped || solo) return;
    leader=true;
    clearTimeout(timer);
    latest=null;
    receive(null);
    const held=new Promise<void>(resolve=>{release=resolve;});
    start();
    await held;
  }).catch(()=>{leader=false;standalone();});

  return {
    publish,
    close(){
      stopped=true;
      clearTimeout(timer);
      controller.abort();
      release?.();
      channel.close();
    }
  };
}
