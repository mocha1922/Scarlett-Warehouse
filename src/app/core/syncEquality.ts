// Compare plain JSON records without serializing, sorting keys or retaining
// a second copy of every row. Match stableStringify's undefined semantics.
export function sameSyncValue(a:unknown,b:unknown):boolean {
  if(a===b) return true;
  if(!a || !b || typeof a!=='object' || typeof b!=='object') return false;
  if(Array.isArray(a)){
    if(!Array.isArray(b) || a.length!==b.length) return false;
    for(let i=0;i<a.length;i++) if(!sameSyncValue(a[i]??null,b[i]??null)) return false;
    return true;
  }
  if(Array.isArray(b)) return false;
  for(const key in a){
    if(!Object.hasOwn(a,key) || a[key]===undefined) continue;
    if(!Object.hasOwn(b,key) || !sameSyncValue(a[key],b[key])) return false;
  }
  for(const key in b){
    if(Object.hasOwn(b,key) && b[key]!==undefined &&
       (!Object.hasOwn(a,key) || a[key]===undefined)) return false;
  }
  return true;
}
