import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { TranscriptHeights } from "./transcriptViewport";

export function useTranscriptViewport(items: {key:string}[], list:RefObject<HTMLDivElement>,
  following:RefObject<boolean>, layoutToken:string) {
  const enabled=items.length>=200;
  const geometry=useRef(new TranscriptHeights());
  const nodes=useRef(new Map<string,HTMLElement>()), observer=useRef<ResizeObserver>();
  const frame=useRef<number>(), target=useRef<{index:number; inside?:number}>();
  const expectedScroll=useRef<number>();
  const layout=useRef({token:layoutToken,width:0});
  const [viewport,setViewport]=useState({top:0,height:700,version:0});
  const restore=useRef<{key:string;inside:number}>();
  const previouslyEnabled=useRef(enabled);
  const before=geometry.current,el=list.current;
  let anchor=before.keys.length ? {key:before.keys[before.at(el?.scrollTop ?? viewport.top)],
    inside:(el?.scrollTop ?? viewport.top)-before.offset(before.at(el?.scrollTop ?? viewport.top))} : undefined;
  if(enabled && !previouslyEnabled.current && el){
    const top=el.getBoundingClientRect().top;
    for(const node of el.querySelectorAll<HTMLElement>('[data-timeline-key]')){
      const rect=node.getBoundingClientRect(),key=node.dataset.timelineKey!;
      before.measure(key,rect.height);
      if(rect.top<=top && rect.bottom>top)anchor={key,inside:top-rect.top};
    }
  }
  if(before.reconcile(items.map(item=>item.key)) && enabled && !following.current && anchor)restore.current=anchor;
  previouslyEnabled.current=enabled;
  const enabledRef=useRef(enabled);enabledRef.current=enabled;
  const measureRef=useRef<()=>void>(()=>{});
  const schedule=useCallback(()=>{
    if (!enabledRef.current || frame.current!==undefined)return;
    frame.current=window.requestAnimationFrame(()=>{frame.current=undefined;measureRef.current();});
  },[]);
  const register=useCallback((key:string,node:HTMLElement|null)=>{
    const previous=nodes.current.get(key);
    if(previous && previous!==node)observer.current?.unobserve(previous);
    if(node){nodes.current.set(key,node);observer.current?.observe(node);schedule();}
    else nodes.current.delete(key);
  },[schedule]);
  measureRef.current=()=>{
    const el=list.current,g=geometry.current;
    if(!el || !el.clientHeight || !el.clientWidth)return;
    const retained=restore.current;restore.current=undefined;
    const anchor=(retained && g.position(retained.key)) ?? g.at(el.scrollTop),previous=g.offset(anchor);
    const oldTop=retained ? previous+retained.inside : el.scrollTop;
    let changed=false;
    if(layout.current.token!==layoutToken || layout.current.width!==el.clientWidth){
      g.reset();layout.current={token:layoutToken,width:el.clientWidth};changed=true;
    }
    for(const [key,node] of nodes.current)changed=g.measure(key,node.getBoundingClientRect().height)||changed;
    let desired=following.current ? Math.max(0,el.scrollHeight-el.clientHeight) : oldTop+g.offset(anchor)-previous;
    if(target.current!==undefined && nodes.current.has(g.keys[target.current.index])){
      const {index,inside}=target.current;
      desired=Math.max(0,g.offset(index)+(inside ?? (g.height(index)-el.clientHeight)/2));
      target.current=undefined;
    }
    if(Math.abs(desired-el.scrollTop)>1){el.scrollTo({top:desired,behavior:"auto"});expectedScroll.current=el.scrollTop;}
    const top=el.scrollTop,height=el.clientHeight;
    setViewport(old=>changed || Math.abs(old.top-top)>.5 || old.height!==height ? {top,height,version:old.version+1} : old);
  };
  useLayoutEffect(()=>{
    if(!enabled)return;
    const resize=typeof ResizeObserver==="undefined" ? undefined : new ResizeObserver(schedule);
    observer.current=resize;
    if(list.current)resize?.observe(list.current);
    for(const node of nodes.current.values())resize?.observe(node);
    schedule();
    return ()=>{resize?.disconnect();observer.current=undefined;if(frame.current!==undefined)window.cancelAnimationFrame(frame.current);frame.current=undefined;};
  },[enabled,list,schedule]);
  useLayoutEffect(()=>{
    const el=list.current;
    if(!enabled || !following.current || !el)return;
    const bottom=Math.max(0,el.scrollHeight-el.clientHeight);
    // Keep the current bottom through insertions before scroll events can
    // interpret the previous bottom as a move into history.
    if(Math.abs(bottom-el.scrollTop)>1){
      el.scrollTop=bottom;
      expectedScroll.current=el.scrollTop;
    }
  },[enabled,items.length,following,list]);
  useLayoutEffect(()=>{schedule();},[items,layoutToken,schedule,viewport.version]);
  const scrollToIndex=useCallback((index:number,inside?:number)=>{
    if(!enabledRef.current)return;
    target.current=following.current ? undefined : {index,inside};
    const top=following.current ? Math.max(0,geometry.current.total-(list.current?.clientHeight ?? 0)) : geometry.current.offset(index)+(inside ?? 0);
    list.current?.scrollTo({top,behavior:"auto"});
    expectedScroll.current=list.current?.scrollTop;
    setViewport(old=>({...old,top,version:old.version+1}));schedule();
  },[list,schedule,following]);
  const g=geometry.current;
  const top=following.current ? Math.max(0,g.total-viewport.height) : viewport.top;
  return {enabled,register,onScroll:schedule,scrollToIndex,
    anchor: () => {
      const top=list.current?.scrollTop ?? 0;
      const index=g.at(top);
      return {index,inside:top-g.offset(index)};
    },
    programmaticScroll:()=>{
      const expected=expectedScroll.current;
      if(expected!==undefined && Math.abs((list.current?.scrollTop ?? -1)-expected)<1)return true;
      expectedScroll.current=undefined;
      return false;
    },
    ...(enabled ? g.window(top,viewport.height) : {start:0,end:items.length,before:0,after:0})};
}
