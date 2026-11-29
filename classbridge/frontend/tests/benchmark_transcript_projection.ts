// CPU projection only, excludes React, layout and browser paint. No API calls.
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { initialTranscript,applyEvent,orderedSegments } from "../src/lib/events.ts";
import { buildTimeline } from "../src/lib/timeline.ts";
import type { Segment } from "../src/lib/types.ts";
function stats(values:number[]){values.sort((a,b)=>a-b);return {p50_ms:values[Math.floor(values.length/2)],p95_ms:values[Math.ceil(.95*values.length)-1]};}
const results=[];
for(const count of [500,1000,3000,5000]){
  const segments:Segment[]=Array.from({length:count},(_,i)=>({sentence_id:String(i),stream_id:"mock",source_revision:1,
    translation_revision:1,text:"오늘은 RAG를 공부합니다. English mixed classroom.",translation:"今天学习检索增强生成。",
    start_ms:i*1000,end_ms:i*1000+900,status:"final",source_status:"final",mode:"demo"}));
  let state=initialTranscript("mock",segments);orderedSegments(state);
  const reducer:number[]=[],projection:number[]=[],timeline:number[]=[];
  for(let revision=1;revision<=50;revision++){
    const start=performance.now();state=applyEvent(state,{type:"transcript.partial",session_id:"mock",stream_id:"mock",sentence_id:"tail",
      event_id:String(revision),event_seq:0,source_revision:revision,text:`RAG classroom update ${revision}`,start_ms:count*1000});
    const middle=performance.now(),projected=orderedSegments(state),end=performance.now();buildTimeline(projected,[]);const finish=performance.now();
    reducer.push(middle-start);projection.push(end-middle);timeline.push(finish-end);
  }
  results.push({rows:count,samples:50,reducer:stats(reducer),ordered_projection_and_sort:stats(projection),timeline_and_sort:stats(timeline)});
}
writeFileSync(process.argv[2],JSON.stringify({mode:"Node CPU microbenchmark; no DOM or model latency",results},null,2));
console.log(JSON.stringify(results,null,2));
