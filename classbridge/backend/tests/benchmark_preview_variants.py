"""Deterministic A/B/C scheduler experiment; synthetic ASR + virtual Mock MT.

No cloud/network calls. Times separate candidate/admission/model/event boundaries.
Frontend visibility is NOT measured by this backend experiment.
"""
import argparse
import asyncio
import json
import math
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from app.config import Settings
from app.services.incremental_translation import IncrementalTranslator, PreviewBudget, translation_spec


def stats(values):
    ordered=sorted(values)
    return {'samples':len(values),'p50_ms':round(ordered[len(ordered)//2],2) if values else None,
            'p95_ms':round(ordered[math.ceil(.95*len(ordered))-1],2) if values else None}


async def trial(name,owners):
    variants={'A':(.25,.5,2.4,1,40),'B':(.25,.4,1.5,1,40),'C':(.2,.4,1.2,2,60)}
    stable,interval,maxwait,concurrency,perminute=variants[name]
    config=Settings(_env_file=None,preview_min_stable_seconds=stable,preview_interval_seconds=interval,
        preview_max_wait_seconds=maxwait,preview_concurrency=concurrency,preview_calls_per_minute=perminute)
    clock=[100.];sleepers=[];calls=[];events=[];candidates={};budget_wait=[];pending={};cancelled=[];trace=[]
    class Budget(PreviewBudget):
        def acquire(self,stamp,*args,owner=None,**kwargs):
            if owner is not None:pending.setdefault(owner,stamp)
            result=super().acquire(stamp,*args,owner=owner,**kwargs)
            if result and owner is not None:budget_wait.append((stamp-pending.pop(owner,stamp))*1000)
            return result
        def withdraw(self,owner):
            super().withdraw(owner)
            # Admission uses withdraw too; pending is popped after successful acquire.
    budget=Budget()
    async def sleep(seconds):
        future=asyncio.get_running_loop().create_future();sleepers.append((clock[0]+seconds,future));await future
    class MT:
        def __init__(self,owner):self.owner=owner
        async def translate_stream(self,text,**kwargs):
            sid=next(sid for sid,entry in translators[self.owner].sentences.items() if entry.task is asyncio.current_task())
            record={'owner':self.owner,'sid':sid,'text':text,'started':clock[0],'first':None};calls.append(record)
            try:
                await sleep(.45);record['first']=clock[0];yield '今'
                await sleep(.1);yield '天学习'
                await sleep(.15);yield ' RAG。'
            except asyncio.CancelledError:cancelled.append(record);raise
    translators=[]
    for owner in range(owners):
        async def publish(sid,revision,start,end,text,metadata,owner=owner):
            events.append(dict(owner=owner,sid=sid,revision=revision,at=clock[0],text=text,**metadata))
            trace.append(dict(owner=owner,at=clock[0],candidate_at=candidates.get((owner,sid,metadata['preview_source_text'])),
                event=dict(type='translation.partial',session_id=f'mock-{owner}',stream_id=f'mock-{owner}',
                    sentence_id=sid,source_revision=revision,translation_revision=revision,translation=text,
                    target_language='zh-CN',**{k:v for k,v in metadata.items() if k.startswith('preview_')})))
        translators.append(IncrementalTranslator(config,f'mock-{owner}',translation_spec(config,[]),MT(owner),publish,
            clock=lambda:clock[0],budget=budget))
    # One growing Korean/English phrase every 400ms, new sentence each 6s.
    # Same source trace and 450ms model first token for every variant.
    words=['오늘은','RAG','retrieval','augmented','generation','모델을','함께','공부합니다.','Next','topic','is','neural','networks.','감사합니다.']
    try:
        for step in range(7601):
            clock[0]=100+step*.01
            due=[x for x in sleepers if x[0]<=clock[0]+1e-8]
            sleepers[:]=[x for x in sleepers if x[0]>clock[0]+1e-8]
            for _,future in due:
                if not future.done():future.set_result(None)
            if step<6000 and step%40==0:
                sentence=step//600;within=(step%600)//40
                for owner,tr in enumerate(translators):
                    # Complete words retained at each source revision.
                    text=' '.join(words[:min(within+1,len(words))])
                    preview=tr.update(str(sentence),within+1,text,sentence*6000,step*10)
                    trace.append(dict(owner=owner,at=clock[0],event=dict(type='transcript.partial',
                        session_id=f'mock-{owner}',stream_id=f'mock-{owner}',sentence_id=str(sentence),
                        source_revision=within+1,text=text,stable_preview=preview.stable_preview,
                        unstable_tail=preview.unstable_tail,start_ms=sentence*6000,end_ms=step*10)))
            for owner,tr in enumerate(translators):
                for sid,entry in list(tr.sentences.items()):
                    text=tr.candidate(sid,entry,clock[0])
                    if text:candidates.setdefault((owner,sid,text),clock[0])
                tr.tick()
            for _ in range(4):await asyncio.sleep(0)
        queue=[(r['started']-candidates.get((r['owner'],r['sid'],r['text']),r['started']))*1000 for r in calls]
        model=[(r['first']-r['started'])*1000 for r in calls if r['first'] is not None]
        first_events={}
        for e in events:first_events.setdefault((e['owner'],e['sid'],e['preview_request_id']),e)
        event_lags=[(e['at']-candidates.get((e['owner'],e['sid'],e['preview_source_text']),e['at']))*1000 for e in first_events.values()]
        counts=[sum(r['owner']==owner for r in calls) for owner in range(owners)]
        identities=[(r['owner'],r['sid'],r['text']) for r in calls]
        formed={}
        for (owner,sid,_),at in candidates.items():formed.setdefault((owner,sid),(at-100-int(sid)*6)*1000)
        return dict(variant=name,sessions=owners,settings=dict(stable=stable,interval=interval,maxwait=maxwait,
            concurrency=concurrency,calls_per_minute=perminute),requests=len(calls),per_session_requests=counts,
            duplicate_requests=len(identities)-len(set(identities)),cancelled_before_cleanup=len(cancelled),
            estimated_input_characters=sum(len(r['text']) for r in calls),
            source_start_to_candidate=stats(list(formed.values())),
            candidate_to_request=stats(queue),budget_admission_wait=stats(budget_wait),model_first_token=stats(model),
            candidate_to_first_event=stats(event_lags),first_visible_translation=None,continuous_visible_lag=None,
            note='Candidate first observed by actual candidate(); event latency includes queue+budget+Mock model. No frontend or cloud timing.',
            projection_trace=trace)
    finally:
        for tr in translators:await tr.close()
        assert budget.active==0 and not any(tr.tasks for tr in translators)


async def main():
    parser=argparse.ArgumentParser();parser.add_argument('--output',required=True);args=parser.parse_args()
    report={'kind':'virtual Mock scheduler comparison; production defaults unchanged','runs':[]};traces=[]
    for owners in (1,2):
        for name in ('A','B','C'):
            run=await trial(name,owners)
            traces.append(dict(variant=name,sessions=owners,events=run.pop('projection_trace')))
            report['runs'].append(run)
    Path(args.output).with_suffix('.trace.json').write_text(json.dumps(traces,ensure_ascii=False),encoding='utf-8')
    Path(args.output).write_text(json.dumps(report,indent=2,ensure_ascii=False),encoding='utf-8')
    print(json.dumps(report,indent=2,ensure_ascii=False))


if __name__=='__main__':asyncio.run(main())
