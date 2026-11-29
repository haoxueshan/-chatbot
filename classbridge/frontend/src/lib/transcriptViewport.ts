// Geometry only. No transcript copies, React, timers or network ownership.
export class TranscriptHeights {
  keys: string[] = [];
  private positions = new Map<string,number>();
  private measured = new Map<string,number>();
  private tree: number[] = [0];
  constructor(readonly estimate = 180) {}
  reconcile(keys: string[]) {
    if (keys.length === this.keys.length && keys.every((key,i)=>key===this.keys[i])) return false;
    this.keys=keys;this.positions=new Map(keys.map((key,i)=>[key,i]));
    for(const key of this.measured.keys())if(!this.positions.has(key))this.measured.delete(key);
    this.tree=new Array(keys.length+1).fill(0);
    keys.forEach((key,i)=>this.add(i,this.measured.get(key) ?? this.estimate));
    return true;
  }
  position(key:string) { return this.positions.get(key); }
  reset() { this.measured.clear();this.tree=new Array(this.keys.length+1).fill(0);this.keys.forEach((_,i)=>this.add(i,this.estimate)); }
  private add(index:number,delta:number) { for(let i=index+1;i<this.tree.length;i+=i&-i)this.tree[i]+=delta; }
  height(index:number) { return this.measured.get(this.keys[index]) ?? this.estimate; }
  measure(key:string,height:number) {
    const index=this.positions.get(key);
    if(index===undefined || !Number.isFinite(height) || height<=0 || Math.abs(this.height(index)-height)<.5)return false;
    const delta=height-this.height(index);this.measured.set(key,height);this.add(index,delta);return true;
  }
  offset(index:number) { let sum=0;for(let i=Math.min(index,this.keys.length);i>0;i-=i&-i)sum+=this.tree[i];return sum; }
  get total() { return this.offset(this.keys.length); }
  at(offset:number) {
    let index=0,sum=0,bit=1;
    while(bit*2<this.tree.length)bit*=2;
    for(;bit;bit>>=1) { const next=index+bit;if(next<this.tree.length && sum+this.tree[next]<=offset){index=next;sum+=this.tree[next];} }
    return Math.min(index,Math.max(0,this.keys.length-1));
  }
  window(top:number,height:number,overscan=600) {
    if(!this.keys.length)return {start:0,end:0,before:0,after:0};
    const start=this.at(Math.max(0,top-overscan)),end=Math.min(this.keys.length,this.at(top+height+overscan)+1);
    return {start,end,before:this.offset(start),after:this.total-this.offset(end)};
  }
}
