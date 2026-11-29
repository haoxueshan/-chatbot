import { useCallback, type ReactNode } from "react";
export function TranscriptViewportRow({id,register,children}:{id:string;
  register:(key:string,node:HTMLElement|null)=>void;children:ReactNode}) {
  const ref=useCallback((node:HTMLDivElement|null)=>register(id,node),[id,register]);
  return <div className="transcript-viewport-row" ref={ref}>{children}</div>;
}
