import assert from "node:assert/strict";
import { test } from "node:test";
import { TranscriptHeights } from "../src/lib/transcriptViewport.ts";

test("variable-height geometry preserves identity across reorder and removes retired rows",()=>{
  const g=new TranscriptHeights(100);g.reconcile(['a','b','c']);
  g.measure('b',350);assert.equal(g.total,550);assert.equal(g.offset(2),450);
  assert.equal(g.at(99),0);assert.equal(g.at(100),1);assert.equal(g.at(449),1);assert.equal(g.at(450),2);
  g.reconcile(['b','a','d']);assert.equal(g.height(0),350);assert.equal(g.height(2),100);
  g.measure('c',900);assert.equal(g.total,550);
  g.reset();assert.equal(g.total,300);
});

test("5000 historical records retain accurate offsets while the render window stays bounded",()=>{
  const g=new TranscriptHeights(180),keys=Array.from({length:5000},(_,i)=>String(i));g.reconcile(keys);
  const expected=new Array(5000).fill(180);
  for(let i=0;i<5000;i+=7){expected[i]=40+i%1000;g.measure(keys[i],expected[i]);}
  for(let i=0;i<5000;i+=113){
    assert.equal(g.offset(i),expected.slice(0,i).reduce((a,b)=>a+b,0));
    assert.equal(g.at(g.offset(i)+.1),i);
  }
  const w=g.window(g.offset(2500),700);
  assert.ok(w.end-w.start<40);
  assert.equal(w.before+expected.slice(w.start,w.end).reduce((a,b)=>a+b,0)+w.after,g.total);
  assert.equal(g.keys.length,5000);
});

test("layout changes invalidate stale heights and invalid measurements never corrupt scroll geometry",()=>{
  const g=new TranscriptHeights(100);g.reconcile(['a','b']);
  for(const height of [0,-1,NaN,Infinity])assert.equal(g.measure('a',height),false);
  assert.equal(g.total,200);g.measure('a',500);g.reset();assert.equal(g.total,200);
  g.reconcile([]);assert.deepEqual(g.window(0,700),{start:0,end:0,before:0,after:0});
});
