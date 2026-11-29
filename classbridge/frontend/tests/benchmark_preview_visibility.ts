// Reducer-visible timing under the backend's deterministic A/B/C trace.
// This is not a browser paint measurement or real model latency.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { transpileModule, ModuleKind } from "typescript";
const baseline="04e11a87359035dc2a469514479f55c0943fdf7b";
async function load(source:string){
  const js=transpileModule(source,{compilerOptions:{module:ModuleKind.ESNext}}).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}
const traces=JSON.parse(readFileSync(process.argv[2],"utf8"));
const old=await load(execFileSync("git",["show",`${baseline}:classbridge/frontend/src/lib/events.ts`],{encoding:"utf8"}));
const current=await load(readFileSync(new URL("../src/lib/events.ts",import.meta.url),"utf8"));
function stats(values:number[]){
  values.sort((a,b)=>a-b);
  return {samples:values.length,p50_ms:values[Math.floor(values.length/2)] ?? null,
    p95_ms:values[Math.ceil(values.length*.95)-1] ?? null};
}
function replay(api:any,trace:any){
  const states=Array.from({length:trace.sessions},(_,i)=>api.initialTranscript(`mock-${i}`));
  const candidates=new Map<string,number>(),seen=new Set<string>(),visible=new Map<string,number>();
  const lags:number[]=[];let regressions=0,index=0;
  for(const entry of trace.events){
    const e={event_seq:0,event_id:`trace-${++index}`,mode:"real",...entry.event},owner=entry.owner;
    const key=`${owner}:${e.sentence_id}`;
    if(e.preview_request_id && entry.candidate_at!=null)candidates.set(`${key}:${e.preview_request_id}`,entry.candidate_at);
    states[owner]=api.applyEvent(states[owner],e);
    const segment=api.orderedSegments(states[owner]).find((s:any)=>s.sentence_id===e.sentence_id);
    if(!segment?.translation || !segment.preview_request_id)continue;
    const request=segment.preview_request_id,id=`${key}:${request}`,before=visible.get(key);
    if(before && request<before && e.type==="transcript.partial")regressions++;
    visible.set(key,request);
    if(seen.has(id))continue;
    seen.add(id);
    const candidate=candidates.get(id);
    if(candidate!==undefined)lags.push(Math.round((entry.at-candidate)*1000));
  }
  return {candidate_to_reducer_visible:stats(lags),request_regressions_on_source_growth:regressions};
}
const result={measurement:"virtual candidate formation to reducer-visible text, excludes browser paint",baseline,
  runs:traces.map((trace:any)=>({variant:trace.variant,sessions:trace.sessions,before:replay(old,trace),after:replay(current,trace)}))};
writeFileSync(process.argv[3],JSON.stringify(result,null,2));
console.log(JSON.stringify(result,null,2));
