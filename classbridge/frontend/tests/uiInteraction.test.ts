import assert from "node:assert/strict";
import { test, afterEach, after } from "node:test";
import { Window } from "happy-dom";

// Real DOM events and React effects (not SSR snapshots). No live services or data.
const dom = new Window({ url: "http://localhost/" });
for (const name of [
  "window",
  "document",
  "navigator",
  "location",
  "history",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "Node",
  "NodeFilter",
  "Element",
  "Event",
  "KeyboardEvent",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "HTMLTextAreaElement",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === "window" ? dom : (dom as any)[name],
  });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { Sidebar, ResponsiveSidebar, Titlebar } =
  await import("../src/components/Shell.tsx");
const { Home, NewSession } = await import("../src/components/Home.tsx");
const { Settings } = await import("../src/components/Settings.tsx");
const { ASRModels, ASRSelector } = await import("../src/components/ASRModels.tsx");
const { Library } = await import("../src/components/Library.tsx");
const { SessionView } = await import("../src/components/SessionView.tsx");
const { default: App } = await import("../src/App.tsx");
const { FolderNavigation, FolderManager } = await import("../src/components/SessionFolders.tsx");
const h = React.createElement;

test("finalization health remains visible, retains the last model and rejects old-stream health", async () => {
  const { AudioCapture } = await import("../src/lib/audio.ts");
  const originalStart=AudioCapture.prototype.start, originalStop=AudioCapture.prototype.stop;
  AudioCapture.prototype.start=async function () {};
  AudioCapture.prototype.stop=function () {};
  try {
    const view=await mount(h(SessionView,{session:other,preferences,onActivity(){},refresh(){},back(){},notify(){},openSession(){},deleted(){}}));
    const socket=Socket.instances.at(-1)!;
    await act(async()=>socket.open());await click("继续录音");
    const request=socket.sent.find(e=>e.type==="start").request_id;
    await act(async()=>socket.event({type:"session.state",session_id:other.id,stream_id:"capture-one",request_id:request,
      event_seq:1,state:"recording",ready:true,asr_provider:"aliyun",asr_model:"qwen-audio-3.1-asr-flash-streaming",asr_effective_language_hints:["ko","en"]}));
    await click("停止录音");
    const diagnostics={received_audio_ms:1000,sent_audio_ms:900,queued_audio_ms:20,outstanding_audio_ms:100,
      server_queue_max_ms:8000,last_audio_age_ms:20,last_transcript_age_ms:20,input_dbfs:-25,transcript_events:1,
      finalization_phase:"ARCHIVE_COMMIT",archive_state:"COMMITTING",asr_state:"DRAINING",asr_model:"qwen-audio-3.1-asr-flash-streaming"};
    await act(async()=>socket.event({type:"capture.health",session_id:other.id,stream_id:"capture-one",request_id:request,event_seq:0,diagnostics}));
    assert.equal(button("正在保存录音文件").disabled,true);
    assert.ok(view.container.textContent?.includes("旧录音仍在收尾"));
    await act(async()=>socket.event({type:"session.state",session_id:other.id,stream_id:"capture-one",request_id:request,event_seq:2,
      state:"stopped",captured_ms:1000,diagnostics:{...diagnostics,finalization_phase:"DONE",archive_state:"SAVED",capture_state:"STOPPED"}}));
    assert.equal(button("继续录音").disabled,false);
    assert.ok(view.container.textContent?.includes("录音文件已确认保存"));
    assert.ok(view.container.textContent?.includes("qwen-audio-3.1-asr-flash-streaming"));
    await click("继续录音");
    await act(async()=>socket.event({type:"capture.health",session_id:other.id,stream_id:"capture-one",request_id:request,event_seq:0,
      diagnostics:{...diagnostics,first_failure_code:"old-failure"}}));
    assert.ok(!view.container.textContent?.includes("old-failure"));
    await view.render(null);
  } finally {AudioCapture.prototype.start=originalStart;AudioCapture.prototype.stop=originalStop;}
});

test("diagnostics clipboard failure exposes only the explicit manual-copy whitelist",async()=>{
  const { CaptureDiagnostics }=await import("../src/components/CaptureDiagnostics.tsx");
  const descriptor=Object.getOwnPropertyDescriptor(navigator,"clipboard");
  Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async()=>{throw Error("unavailable");}}});
  try {
    const health={received_audio_ms:1,sent_audio_ms:1,queued_audio_ms:0,last_audio_age_ms:0,
      last_transcript_age_ms:0,input_dbfs:-20,transcript_events:1,Authorization:"secret",text:"private speech"};
    const view=await mount(h(CaptureDiagnostics,{health,observedAt:null,browserBufferMs:0}));
    await click("复制脱敏诊断");
    const textarea=view.container.querySelector("textarea")!;
    assert.ok(textarea.readOnly && textarea.value.includes('"diagnostic_schema": 1'));
    assert.ok(!textarea.value.includes("secret") && !textarea.value.includes("private speech"));
    assert.ok(view.container.textContent?.includes("剪贴板不可用"));
    await view.render(null);
  } finally {
    if(descriptor)Object.defineProperty(navigator,"clipboard",descriptor);
    else Reflect.deleteProperty(navigator,"clipboard");
  }
});

test("folder navigation selects filters and respects disabled state", async () => {
  const selected: string[] = [];
  const props = {
    folders: [{ id: "course", name: "课程", session_count: 2, created_at: "", updated_at: "" }],
    selected: "",
    select: (id: string) => selected.push(id),
    manage: () => selected.push("manage"),
  };
  const view = await mount(h(FolderNavigation, props));
  const select = view.container.querySelector("select")!;
  assert.equal(select.options.length, 3);
  await act(async () => {
    select.value = "course";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  assert.deepEqual(selected, ["course"]);
  await click("管理文件夹", view.container);
  assert.deepEqual(selected, ["course", "manage"]);
  await view.render(h(FolderNavigation, { ...props, selected: "course", disabled: true }));
  assert.equal(select.value, "course");
  assert.equal(select.disabled, true);
  assert.equal(button("管理文件夹", view.container).disabled, true);
});

test("folder deletion requires confirmation and retains failure feedback", async () => {
  const removed: string[] = [];
  await mount(h(FolderManager, {
    folders: [{ id: "course", name: "课程", session_count: 2, created_at: "", updated_at: "" }],
    close: () => {},
    save: async () => {},
    remove: async (id: string) => { removed.push(id); throw new Error("删除失败"); },
  }));
  await click("删除");
  assert.deepEqual(removed, []);
  assert.match(document.body.textContent || "", /内容不会删除/);
  await click("取消");
  assert.deepEqual(removed, []);
  await click("删除");
  await click("确认删除文件夹");
  assert.deepEqual(removed, ["course"]);
  assert.match(document.body.textContent || "", /删除失败/);
  assert.equal(button("确认删除文件夹").disabled, false);
});
const preferences = {
  theme: "light",
  subtitle_size: 24,
  show_original: true,
  retain_audio: false,
  audio_retention_days: 7,
  terms: [{ source: "작업기억", target: "工作记忆" }],
  asr_context: "인지심리학",
  target_language: "zh-CN",
} as any;
const lesson = {
  id: "lesson",
  title: "韩英课堂",
  mode: "demo",
  kind: "classroom",
  status: "idle",
  retain_audio: false,
  duration_ms: 90000,
  captured_ms: 60000,
  created_at: "2026-11-02T00:00:00Z",
  segments: [],
  stages: [],
} as any;
const other = {
  ...lesson,
  id: "other",
  title: "会议记录",
  kind: "meeting",
  mode: "real",
};
const roots: ReturnType<typeof createRoot>[] = [];
async function mount(element: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  return {
    root,
    container,
    render: async (next: React.ReactNode) => {
      await act(async () => root.render(next));
    },
  };
}
function button(name: string, scope: ParentNode = document) {
  const result = Array.from(
    scope.querySelectorAll<HTMLButtonElement>("button"),
  ).find(
    (b) =>
      b.getAttribute("aria-label") === name || b.textContent?.trim() === name,
  );
  assert.ok(result, `button exists: ${name}`);
  return result;
}
async function click(name: string, scope?: ParentNode) {
  await act(async () => button(name, scope).click());
}
function json(data: unknown) {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json" },
  });
}
function setupApi() {
  globalThis.fetch = async (url) =>
    json(
      String(url).endsWith('/asr/profiles') ? [{id:'asr-default',provider:'aliyun',model_id:'qwen-test',display_name:'Mock Qwen',enabled:true,is_default:true,language_hints:null,provider_options:{},credential_ref:'DASHSCOPE_API_KEY',validation:{valid:true,code:'configured_unverified',message:'Mock configuration'}}] :
      String(url).includes("auth/me")
        ? { id: "u", username: "test" }
        : String(url).endsWith("/settings")
          ? preferences
          : String(url).endsWith("/sessions")
            ? [lesson, other]
            : String(url).includes("/sessions/lesson")
              ? lesson
              : String(url).includes("/sessions/other")
                ? other
                : [],
    );
}
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  sent: any[] = [];
  closed = false;
  onopen: any;
  onmessage: any;
  onerror: any;
  onclose: any;
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  event(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}
globalThis.WebSocket = Socket as any;
setupApi();
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  dom.history.replaceState(null, "", "/");
  Socket.instances.length = 0;
  setupApi();
});
after(async () => dom.happyDOM.close());

test("ASR management CRUD, local checks and selectable-list refresh never silently run paid checks", async () => {
  let profiles:any[]=[];
  const requests:{url:string;method:string;body:any}[]=[];
  const definitions=[
    {id:'aliyun',name:'阿里云 Qwen',default_model:'qwen-test',credential_ref:'DASHSCOPE_API_KEY',implemented:true,options_schema:{properties:{context:{}}}},
    {id:'soniox',name:'Soniox',default_model:'stt-rt-v6',credential_ref:'SONIOX_API_KEY',implemented:true,options_schema:{properties:{terms:{}}}},
    {id:'deepgram',name:'Deepgram Nova-3',default_model:'nova-3',credential_ref:'DEEPGRAM_API_KEY',implemented:false,options_schema:{properties:{}}},
  ];
  globalThis.fetch=async(input,init)=>{
    const url=String(input),method=init?.method || 'GET',body=init?.body?JSON.parse(String(init.body)):{};
    requests.push({url,method,body});
    if(url.endsWith('/providers'))return json(definitions);
    if(url.endsWith('/validate'))return json({valid:true,message:'本地检查完成',paid_request:false});
    const id=url.split('/').at(-1);
    if(method==='POST')profiles.push({...body,id:'p1',validation:{valid:body.enabled,message:'本地配置有效'}});
    if(method==='PATCH')profiles=profiles.map(p=>p.id===id?{...p,...body,validation:{valid:body.enabled??p.enabled,message:'状态已更新'}}:p);
    if(method==='DELETE')profiles=profiles.filter(p=>p.id!==id);
    return json(method==='GET'?profiles:profiles[0] || {ok:true});
  };
  const oldConfirm=globalThis.confirm;
  globalThis.confirm=()=>true;
  const view=await mount(h(React.Fragment,null,h(ASRModels),h(ASRSelector,{value:'',onChange(){}})));
  const options=()=>Array.from(view.container.querySelector<HTMLSelectElement>('[aria-label="语音识别模型"]')!.options).map(o=>o.value);
  try {
    assert.match(view.container.textContent!,/Deepgram Nova-3：尚未接入/);
    await click('新增模型配置');
    const provider=document.querySelector<HTMLSelectElement>('[aria-label="ASR 供应商"]')!;
    await act(async()=>{provider.value='soniox';provider.dispatchEvent(new Event('change',{bubbles:true}));});
    assert.equal(document.querySelector<HTMLInputElement>('[aria-label="API 模型 ID"]')!.value,'stt-rt-v6');
    await click('保存模型');
    assert.equal(profiles[0].credential_ref,'SONIOX_API_KEY');
    assert.deepEqual(options(),['','p1']);
    assert.ok(!requests.some(r=>r.body.api_key || r.body.live===true));
    await click('设为默认');assert.equal(profiles[0].is_default,true);
    await click('编辑');
    const name=document.querySelector<HTMLInputElement>('[aria-label="模型显示名称"]')!;
    await act(async()=>{Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype,'value')!.set!.call(name,'韩英课堂模型');name.dispatchEvent(new Event('input',{bubbles:true}));});
    await click('保存模型');assert.equal(profiles[0].display_name,'韩英课堂模型');
    await click('配置检查');
    assert.deepEqual(requests.find(r=>r.url.endsWith('/validate'))!.body,{live:false,confirm_paid:false});
    assert.match(view.container.textContent!,/本地检查完成/);
    await click('停用');assert.deepEqual(options(),['']);
    assert.equal(profiles[0].is_default,false);
    await click('启用');assert.deepEqual(options(),['','p1']);
    globalThis.confirm=()=>false;
    await click('真实连通测试（可能计费）');
    assert.equal(requests.filter(r=>r.url.endsWith('/validate')).length,1);
    globalThis.confirm=()=>true;
    await click('删除');assert.equal(profiles.length,0);assert.deepEqual(options(),['']);
  } finally {globalThis.confirm=oldConfirm;}
});

test("ASR session selection patches only idle session and keeps the same WebSocket", async () => {
  const fallback=globalThis.fetch;const changed:any[]=[];
  globalThis.fetch=async(url,init)=>{
    if(init?.method==='PATCH'){changed.push(JSON.parse(String(init.body)));return json({...other,asr_profile_id:'asr-default'});}
    return fallback(url,init);
  };
  let refreshes=0;
  const props={session:other,preferences,onActivity(){},refresh(){refreshes++;},back(){},notify(){},openSession(){},deleted(){}};
  const view=await mount(h(SessionView,props));
  const socket=Socket.instances.at(-1)!;
  const select=view.container.querySelector<HTMLSelectElement>('[aria-label="语音识别模型"]')!;
  await act(async()=>{select.value='asr-default';select.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.deepEqual(changed,[{asr_profile_id:'asr-default'}]);assert.equal(refreshes,1);
  for(const status of ['preparing','recording','processing']){
    await view.render(h(SessionView,{...props,session:{...other,status}}));
    assert.equal(select.disabled,true);
  }
  assert.equal(Socket.instances.length,1);assert.equal(socket.closed,false);
});

for (const ending of ['normal', 'timeout', 'disconnect', 'microphone', 'server-stop', 'unmount'] as const) {
  test(`normal flush ${ending} preserves generation until tail or emergency cancellation`, async () => {
    const {useLive} = await import('../src/lib/useLive.ts');
    const {AudioCapture} = await import('../src/lib/audio.ts');
    const originals = {start:AudioCapture.prototype.start,stop:AudioCapture.prototype.stop,finish:AudioCapture.prototype.finish};
    let onFrame!: (f:ArrayBuffer)=>void, interrupt!: (s:string)=>void, resolve!: (r:any)=>void;
    let state!: ReturnType<typeof useLive>, finishes=0;
    AudioCapture.prototype.start = async function(f,_l,i){onFrame=f;interrupt=i;};
    AudioCapture.prototype.stop = function(){};
    AudioCapture.prototype.finish = function(){finishes++; return new Promise(r=>{resolve=r;});};
    function Probe(){state=useLive(other,()=>{});return null;}
    try {
      const view=await mount(h(Probe));
      const socket=Socket.instances.at(-1)!;
      (socket as any).bufferedAmount=0;
      await act(async()=>socket.open()); await act(async()=>state.start());
      const request=socket.sent.find(e=>e.type==='start').request_id;
      await act(async()=>socket.event({type:'session.state',session_id:other.id,stream_id:'current',request_id:request,event_seq:1,state:'recording',ready:true}));
      const order:string[]=[];const send=socket.send.bind(socket);
      socket.send=((v:string|ArrayBuffer)=>{if(v instanceof ArrayBuffer)order.push(`pcm:${v.byteLength}`);else {order.push(JSON.parse(v).type);send(v);}}) as typeof socket.send;
      await act(async()=>{state.stop();state.stop();});
      assert.equal(finishes,1);assert.equal(state.flushing,true);assert.equal(state.active,true);
      await act(async()=>state.start());assert.equal(finishes,1);
      if(ending==='disconnect') await act(async()=>{socket.readyState=3;onFrame(new ArrayBuffer(100));});
      if(ending==='microphone') await act(async()=>interrupt('microphone interrupted'));
      if(ending==='server-stop') await act(async()=>socket.event({type:'session.state',session_id:other.id,stream_id:'current',request_id:request,event_seq:2,state:'stopped'}));
      if(ending==='unmount') await view.render(h('div'));
      const before=order.filter(x=>x==='stop').length;
      await act(async()=>{onFrame(new ArrayBuffer(200));resolve({status:ending==='timeout'?'timeout':'complete',emitted_samples:100});});
      if(ending==='normal') assert.deepEqual(order,['pcm:200','stop']);
      else if(ending==='timeout') {
        assert.deepEqual(order,['pcm:200','capture.gap','stop']);
        assert.equal(socket.sent.find(e=>e.type==='capture.gap').browser_diagnostics.flush_status,'timeout');
        await act(async()=>state.stop());
        assert.equal(order.filter(x=>x==='stop').length,1);
      }
      else {assert.equal(order.includes('pcm:200'),false);assert.equal(order.filter(x=>x==='stop').length,before);}
    } finally {Object.assign(AudioCapture.prototype,originals);}
  });
}

for (const failure of ["backpressure", "configured-backpressure", "closed", "send-throws"]) {
  test(`audio ${failure} releases capture once and rejects late frames`, async () => {
    const { useLive } = await import("../src/lib/useLive.ts");
    const { AudioCapture } = await import("../src/lib/audio.ts");
    const originalStart = AudioCapture.prototype.start, originalStop = AudioCapture.prototype.stop;
    let onFrame!: (frame: ArrayBuffer) => void, stopped = 0, state!: ReturnType<typeof useLive>;
    AudioCapture.prototype.start = async function (callback) { onFrame = callback; };
    AudioCapture.prototype.stop = function () { stopped++; };
    function Probe() { state = useLive(other, () => {}); return null; }
    try {
      await mount(h(Probe));
      const socket = Socket.instances.at(-1)! as Socket & { bufferedAmount: number };
      await act(async () => socket.open());
      await act(async () => state.start());
      const request = socket.sent.find(e => e.type === "start").request_id;
      const configured=failure==="configured-backpressure";
      await act(async () => socket.event({type:"session.state",session_id:other.id,stream_id:"current",request_id:request,event_seq:1,state:"recording",ready:true,
        ...(configured?{audio_runtime:{browser_buffer_warning_ms:1500,browser_buffer_max_ms:8000}}:{})}));
      socket.bufferedAmount = (configured?8000:2000)*32-640;
      const send = socket.send.bind(socket);
      let frames = 0, controls = 0;
      socket.send = ((data: string | ArrayBuffer) => {
        if (data instanceof ArrayBuffer) {
          if (failure === "send-throws") throw new Error("mock audio write failed");
          frames++; socket.bufferedAmount += data.byteLength;
        } else {
          controls++;
          if (failure === "send-throws") throw new Error("mock control write failed");
          send(data);
        }
      }) as typeof socket.send;
      if(configured){
        socket.bufferedAmount=1600*32;
        await act(async()=>onFrame(new ArrayBuffer(640)));
        assert.equal(state.active,true,"warning does not stop capture");assert.equal(stopped,0);
        frames=0;socket.bufferedAmount=8000*32-640;
      }
      if (failure === "closed") socket.readyState = 3;
      await act(async () => { onFrame(new ArrayBuffer(640)); onFrame(new ArrayBuffer(640)); onFrame(new ArrayBuffer(640)); });
      assert.equal(state.active, false);
      assert.equal(stopped, 1);
      assert.equal(frames, failure.includes("backpressure") ? 1 : 0);
      assert.equal(controls, failure.includes("backpressure") ? 2 : failure === "send-throws" ? 1 : 0);
      if (failure === "send-throws") assert.equal(socket.closed, true);
      await act(async () => state.stop());
      assert.equal(stopped, 1);
    } finally {
      AudioCapture.prototype.start = originalStart;
      AudioCapture.prototype.stop = originalStop;
    }
  });
}

test("settings save and restore a selectable default without clearing tagged terms", async () => {
  let saved:any;
  const original={...preferences,terms:[...preferences.terms,{source:"기억",target:"memory",target_language:"en"}]};
  const view=await mount(h(Settings,{preferences:original,save:async(p:any)=>{saved=p;}}));
  const select=view.container.querySelector<HTMLSelectElement>('[aria-label="默认字幕翻译语言"]')!;
  assert.equal(select.options.length,14);
  await act(async()=>{select.value="ja";select.dispatchEvent(new dom.Event("change",{bubbles:true}));});
  await click("保存偏好");
  assert.equal(saved.target_language,"ja");
  assert.deepEqual(saved.terms,original.terms);
  assert.match(view.container.textContent!,/默认字幕翻译语言：日语/);
  await view.render(null);
  await view.render(h(Settings,{preferences:saved,save:async()=>{}}));
  assert.equal(view.container.querySelector<HTMLSelectElement>('[aria-label="默认字幕翻译语言"]')!.value,"ja");
});

test("new session uses the saved target and demo cannot silently call a non-Chinese translation", async () => {
  let saved:any;
  const view=await mount(h(NewSession,{kind:"classroom",defaultTarget:"en",close(){},submit:async(data:any)=>{saved=data;}}));
  const select=document.querySelector<HTMLSelectElement>('[aria-label="字幕翻译目标语言"]')!;
  assert.equal(select.value,"en");
  assert.equal(button("创建会话").disabled,true);
  assert.match(document.body.textContent!,/模拟演示仅支持简体中文/);
  assert.equal(saved,undefined);
  const real=Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(b=>b.textContent?.includes("真实课堂"))!;
  await act(async()=>real.click());
  await click("创建会话");
  assert.equal(saved.target_language,"en");
  assert.equal(saved.mode,"real");
});

test("subtitle labels and RTL direction follow the session snapshot despite preference changes", async () => {
  const props={session:{...lesson,mode:"real",target_language:"ar"},preferences:{...preferences,target_language:"ja"},
    onActivity(){},refresh(){},back(){},notify(){},openSession(){},deleted(){}} as any;
  const view=await mount(h(SessionView,props));
  const socket=Socket.instances.at(-1)!;
  await act(async()=>socket.open());
  const base={session_id:"lesson",stream_id:"s",sentence_id:"1",source_revision:1,translation_revision:1,event_seq:0,start_ms:0,end_ms:1000,mode:"real"};
  await act(async()=>socket.event({...base,type:"transcript.partial",event_id:"p",text:"한국어 원문"}));
  await act(async()=>socket.event({...base,type:"translation.partial",event_id:"t",translation:"مرحبا بالعالم",target_language:"ar"}));
  assert.equal(view.container.querySelector('[lang="ar"]'),null);
  await act(async()=>socket.event({...base,type:"transcript.final",event_id:"f",event_seq:1,text:"한국어 원문"}));
  assert.match(view.container.textContent!,/等待翻译为阿拉伯语/);
  assert.equal(view.container.querySelector('[lang="ar"]')?.getAttribute("dir"),"rtl");
  await act(async()=>socket.event({...base,type:"translation.final",event_id:"tf",event_seq:2,translation:"مرحبا بالعالم",target_language:"ar"}));
  assert.match(view.container.textContent!,/阿拉伯语翻译已完成/);
  await view.render(h(SessionView,{...props,preferences:{...preferences,target_language:"en"}}));
  assert.match(view.container.textContent!,/阿拉伯语翻译已完成/);
  assert.equal(Socket.instances.length,1);
});

test("opening a new-session form from the mobile drawer retains input focus and restores menu on Escape", async () => {
  const original = dom.matchMedia.bind(dom);
  dom.matchMedia = (() => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  })) as any;
  try {
    await mount(h(App));
    await click("打开导航");
    await click("新建会话");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(document.activeElement?.tagName, "INPUT");
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    await act(async () =>
      document.dispatchEvent(
        new dom.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }) as any,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(
      document.activeElement?.getAttribute("aria-label"),
      "打开导航",
    );
  } finally {
    dom.matchMedia = original;
  }
});

test("new-session failure remains retryable; idle Escape dismisses with valid accessible title", async () => {
  let closed = 0;
  await mount(
    h(NewSession, {
      kind: "classroom",
      close: () => closed++,
      submit: async () => {
        throw new Error("测试服务暂不可用");
      },
    }),
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.ok(document.getElementById(dialog.getAttribute("aria-labelledby")!));
  await act(async () =>
    document
      .querySelector("form")!
      .dispatchEvent(
        new dom.Event("submit", { bubbles: true, cancelable: true }) as any,
      ),
  );
  assert.match(
    document.querySelector('[role="alert"]')!.textContent!,
    /测试服务暂不可用/,
  );
  assert.equal(button("创建会话").disabled, false);
  assert.equal(button("关闭").disabled, false);
  await act(async () =>
    document.dispatchEvent(
      new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as any,
    ),
  );
  assert.equal(closed, 1);
});

test("unmounting library clears its polling interval", async () => {
  const realSet = globalThis.setInterval,
    realClear = globalThis.clearInterval;
  const pending = new Set();
  globalThis.setInterval = ((...args: any[]) => {
    const id = (realSet as any)(...args);
    pending.add(id);
    return id;
  }) as any;
  globalThis.clearInterval = ((id: any) => {
    pending.delete(id);
    return realClear(id);
  }) as any;
  try {
    const view = await mount(h(Library, { notify() {} }));
    assert.equal(pending.size, 1);
    await view.render(null);
    assert.equal(pending.size, 0);
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("sidebar callbacks, selected route, create and capture navigation lock", async () => {
  const calls: string[] = [];
  const props = {
    page: "home",
    sessions: [lesson, other],
    activeId: "lesson",
    navigate: (p: string) => calls.push(p),
    select: (s: any) => calls.push(s.id),
    create: () => calls.push("create"),
    disabled: false,
  } as any;
  const view = await mount(h(Sidebar, props));
  await click("资料库");
  await click("新建会话");
  await act(async () =>
    view.container
      .querySelectorAll<HTMLButtonElement>(".recent-item")[1]
      .click(),
  );
  assert.deepEqual(calls, ["library", "create", "other"]);
  assert.equal(button("工作台").getAttribute("aria-current"), "page");
  await view.render(h(Sidebar, { ...props, disabled: true, collapsed: true }));
  await click("工作台");
  await click("新建会话");
  assert.deepEqual(calls, ["library", "create", "other"]);
  assert.equal(
    view.container.querySelectorAll<HTMLButtonElement>(".recent-item")[1]
      .disabled,
    true,
  );
  assert.equal(button("资料库").title, "资料库");
});

test("topbar theme callback and offline state, logout disabled during capture", async () => {
  let toggles = 0,
    logouts = 0;
  const props = {
    title: "工作台",
    dark: false,
    toggle: () => toggles++,
    logout: () => logouts++,
    disabled: true,
    online: false,
    username: "test",
    menu() {},
    collapse() {},
    collapsed: false,
    menuOpen: false,
  };
  const view = await mount(h(Titlebar, props));
  await click("切换深色主题");
  await click("退出登录");
  assert.equal(toggles, 1);
  assert.equal(logouts, 0);
  assert.match(view.container.textContent!, /网络离线/);
  await view.render(h(Titlebar, { ...props, dark: true }));
  assert.ok(button("切换浅色主题"));
});

test("dashboard opens correct session and creates each original kind with actual list statistics", async () => {
  const selected: string[] = [],
    kinds: string[] = [];
  const view = await mount(
    h(Home, {
      sessions: [lesson, other],
      search: "",
      setSearch() {},
      create: (k: string) => kinds.push(k),
      select: (s: any) => selected.push(s.id),
      library() {},
      settings() {},
    }),
  );
  for (const row of view.container.querySelectorAll<HTMLButtonElement>(
    ".session-row",
  ))
    await act(async () => row.click());
  for (const row of view.container.querySelectorAll<HTMLButtonElement>(
    ".dashboard-action",
  ))
    await act(async () => row.click());
  assert.deepEqual(selected, ["lesson", "other"]);
  assert.deepEqual(kinds, ["classroom", "meeting", "interview"]);
  assert.match(view.container.textContent!, /2 分钟/);
  assert.match(view.container.textContent!, /模拟演示/);
  assert.ok(!view.container.textContent!.includes("准确率"));
});

test("batch selection retains failed moves, clears successful moves and resets on filter changes", async () => {
  const calls: unknown[] = [];
  let succeeds = false;
  const props = {
    sessions: [lesson, other], search: "", setSearch() {}, create() {},
    select() {}, library() {}, settings() {},
    folderNavigation: {
      folders: [{ id: "course", name: "课程", session_count: 0, created_at: "", updated_at: "" }],
      selected: "", select() {}, manage() {},
    },
    moveSessions: async (ids: string[], folder: string) => {
      calls.push({ ids, folder });
      return succeeds;
    },
  };
  const view = await mount(h(Home, props));
  const check = () => view.container.querySelector<HTMLInputElement>('[aria-label="选择前100个会话"]')!;
  await act(async () => check().click());
  const target = view.container.querySelector<HTMLSelectElement>('[aria-label="批量移动目标文件夹"]')!;
  await act(async () => {
    target.value = "course";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("移动所选会话");
  assert.deepEqual(calls, [{ ids: ["lesson", "other"], folder: "course" }]);
  assert.equal(check().checked, true);
  await view.render(h(Home, { ...props, moving: true }));
  assert.equal(check().disabled, true);
  assert.equal(button("移动所选会话").disabled, true);
  await view.render(h(Home, props));
  succeeds = true;
  await click("移动所选会话");
  assert.equal(check().checked, false);
  assert.equal(view.container.querySelector('[aria-label="批量移动目标文件夹"]'), null);
  await act(async () => check().click());
  await view.render(h(Home, { ...props, search: "新搜索" }));
  assert.equal(check().checked, false);
  await act(async () => check().click());
  await view.render(h(Home, { ...props, folderNavigation: { ...props.folderNavigation, selected: "course" } }));
  assert.equal(check().checked, false);
});

test("sidebar folders collapse without changing selection and respect recording lock", async () => {
  const calls: string[] = [];
  const props = { variant: "sidebar" as const, folders: [{id:"course",name:"韩英课程",session_count:3,created_at:"",updated_at:""}],
    selected:"course",select:(id:string)=>calls.push(id),manage:()=>calls.push("manage") };
  const view=await mount(h(FolderNavigation,props));
  assert.equal(button("韩英课程").getAttribute("aria-current"),"true");
  await click("收起文件夹");
  assert.equal(view.container.querySelector<HTMLElement>('.folder-sidebar-list')!.hidden,true);
  assert.deepEqual(calls,[]);
  assert.equal(view.container.querySelector('.folder-context')!.textContent,"韩英课程");
  await click("展开文件夹");await click("未分类");
  assert.deepEqual(calls,["unfiled"]);
  await view.render(h(FolderNavigation,{...props,disabled:true}));
  assert.equal(button("韩英课程").disabled,true);assert.equal(button("管理文件夹").disabled,true);
});

test("session actions retain move semantics and Escape returns focus without opening session", async () => {
  let opens=0;const moves:unknown[]=[];
  const view=await mount(h(Home,{sessions:[lesson],search:"",setSearch(){},create(){},select(){opens++;},library(){},settings(){},
    folderNavigation:{folders:[{id:"course",name:"课程",session_count:0,created_at:"",updated_at:""}],selected:"",select(){},manage(){}},
    moveSession:async(id:string,folder:string)=>{moves.push([id,folder]);}}));
  const details=view.container.querySelector<HTMLDetailsElement>('.session-row-tools')!;
  details.open=true;
  const target=details.querySelector('select')!;
  await act(async()=>{target.value="course";target.dispatchEvent(new Event("change",{bubbles:true}));});
  assert.deepEqual(moves,[["lesson","course"]]);assert.equal(opens,0);
  await act(async()=>target.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true})));
  assert.equal(details.open,false);assert.equal(document.activeElement,details.querySelector('summary'));
});

test("settings section navigation keeps unsaved subtitle preferences and focuses the target", async () => {
  const view=await mount(h(Settings,{preferences,save:async()=>{}}));
  const slider=view.container.querySelector<HTMLInputElement>('input[type="range"]')!;
  await act(async()=>{slider.value="32";slider.dispatchEvent(new Event("change",{bubbles:true}));});
  const target=view.container.querySelector<HTMLElement>('#settings-asr')!;
  let scrolls=0;target.scrollIntoView=()=>{scrolls++;};
  await click("识别模型");
  assert.equal(document.activeElement,target);assert.equal(scrolls,1);assert.equal(slider.value,"32");
});

test("locale-only preferences refresh preserves unsaved settings", async () => {
  let saved: any;
  const save = async (value: any) => { saved = value; };
  const view = await mount(h(Settings, { preferences, save }));
  await click("应用韩英远场课堂预设（仍需点击保存）");
  await view.render(h(Settings, { preferences: { ...preferences, ui_language: "ko" }, save }));
  await click("保存偏好");
  assert.equal(saved.asr_language_mode, "ko_en");
  assert.equal(saved.asr_acoustic_profile, "far");
  assert.equal(saved.target_language, preferences.target_language);
});

test("new-session dialog blocks dismissal while submitting and preserves create payload", async () => {
  let closed = 0,
    resolve: (value?: unknown) => void = () => {},
    payload: any;
  const props = {
    kind: "meeting",
    close: () => closed++,
    submit: (data: unknown) => {
      payload = data;
      return new Promise<void>((r) => {
        resolve = r;
      });
    },
  };
  await mount(h(NewSession, props));
  assert.ok(document.querySelector('[role="dialog"]'));
  assert.equal(document.activeElement?.tagName, "INPUT");
  assert.equal(
    (document.querySelector('input[type="checkbox"]') as HTMLInputElement)
      .disabled,
    true,
  );
  await act(async () =>
    document
      .querySelector("form")!
      .dispatchEvent(
        new dom.Event("submit", { bubbles: true, cancelable: true }) as any,
      ),
  );
  assert.equal(payload.kind, "meeting");
  assert.equal(payload.mode, "demo");
  assert.equal(button("关闭").disabled, true);
  await act(async () =>
    document.dispatchEvent(
      new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as any,
    ),
  );
  assert.equal(closed, 0);
  await act(async () => resolve());
});

test("settings preserve all fields and classroom preset saves only on explicit save", async () => {
  let saved: any;
  const view = await mount(
    h(Settings, {
      preferences,
      save: async (value: any) => {
        saved = value;
      },
    }),
  );
  for (const label of [
    "外观与阅读",
    "语言与专业术语",
    "录音与麦克风",
    "音频与隐私",
    "阿里云翻译与知识服务",
    "语音识别模型管理",
    "识别热词强度",
  ])
    assert.ok(view.container.textContent!.includes(label));
  await click("应用韩英远场课堂预设（仍需点击保存）");
  assert.equal(saved, undefined);
  await click("保存偏好");
  assert.equal(saved.asr_language_mode, "ko_en");
  assert.equal(saved.asr_hotword_weight, 4);
  assert.equal(saved.asr_acoustic_profile, "far");
  assert.equal(saved.audio_processing_mode, "standard");
  assert.deepEqual(saved.terms, preferences.terms);
  assert.equal(saved.asr_context, preferences.asr_context);
  for (const key of [
    "theme",
    "subtitle_size",
    "show_original",
    "retain_audio",
    "target_language",
  ])
    assert.equal(saved[key], preferences[key]);
});

test("library keeps native upload entry, types and scanning limits", async () => {
  const view = await mount(h(Library, { notify() {} }));
  const input =
    view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  assert.equal(input.accept, ".pdf,.pptx,.docx");
  let selected = 0;
  input.addEventListener("click", () => selected++);
  await click("上传资料");
  assert.equal(selected, 1);
  assert.match(view.container.textContent!, /40 MB/);
  assert.match(view.container.textContent!, /扫描件/);
  assert.ok(view.container.querySelector(".upload-zone"));
  assert.ok(view.container.querySelector('input[aria-label="搜索资料"]'));
});

test("sidebar breakpoint listener is removed and only one navigation tree renders", async () => {
  const old = dom.matchMedia.bind(dom);
  let removed = 0,
    added = 0;
  const query = {
    matches: true,
    addEventListener() {
      added++;
    },
    removeEventListener() {
      removed++;
    },
  };
  dom.matchMedia = (() => query) as any;
  try {
    const setOpen = () => {};
    const view = await mount(
      h(ResponsiveSidebar, {
        page: "home",
        sessions: [],
        navigate() {},
        select() {},
        create() {},
        disabled: false,
        open: true,
        setOpen,
      }),
    );
    assert.equal(
      document.querySelectorAll('nav[aria-label="主导航"]').length,
      1,
    );
    await view.render(null);
    assert.equal(added, 1);
    assert.equal(removed, 1);
  } finally {
    dom.matchMedia = old;
  }
});

test("subtitle tabs, side collapse, focus and snapshot refresh do not recreate the live socket", async () => {
  const session = {
    ...lesson,
    segments: [
      {
        sentence_id: "sentence",
        stream_id: "stream",
        source_revision: 1,
        translation_revision: 1,
        text: "작업기억은 working memory입니다.",
        translation: "工作记忆是 working memory。",
        status: "final",
        source_final: true,
        translation_final: true,
        start_ms: 0,
        end_ms: 3000,
        mode: "demo",
      },
    ],
  };
  const props = {
    session,
    preferences,
    onActivity() {},
    refresh() {},
    back() {},
    notify() {},
    openSession() {},
    deleted() {},
  };
  const view = await mount(h(SessionView, props));
  const socket = Socket.instances.at(-1)!;
  await act(async () => socket.open());
  assert.match(view.container.textContent!, /작업기억은/);
  assert.match(view.container.textContent!, /工作记忆是/);
  assert.match(view.container.textContent!, /模拟演示，不调用付费 API/);
  assert.match(view.container.textContent!, /已连接/);
  await click("开始模拟");
  assert.ok(socket.sent.some((x) => x.type === "start"));
  const count = Socket.instances.length;
  await click("切换侧栏");
  await click("切换专注阅读");
  await act(async () =>
    view.container
      .querySelectorAll<HTMLButtonElement>(".mobile-tabs button")[2]
      .click(),
  );
  await view.render(h(SessionView, { ...props, session: { ...session } }));
  assert.equal(Socket.instances.length, count);
  assert.equal(socket.closed, false);
  assert.ok(button("停止模拟"));
  await click("停止模拟");
  assert.ok(socket.sent.some((x) => x.type === "stop"));
  await view.render(null);
  assert.equal(socket.closed, true);
});

test("UI language switches preserve the active capture and socket", async () => {
  const { I18nProvider } = await import("../src/i18n/I18nProvider.tsx");
  const { LanguageSwitcher } = await import("../src/components/LanguageSwitcher.tsx");
  const { AudioCapture } = await import("../src/lib/audio.ts");
  const originalStart = AudioCapture.prototype.start, originalStop = AudioCapture.prototype.stop;
  let starts = 0, stops = 0;
  const persisted: string[] = [];
  AudioCapture.prototype.start = async function () { starts++; };
  AudioCapture.prototype.stop = function () { stops++; };
  const props = { session: other, preferences, onActivity(){}, refresh(){}, back(){}, notify(){}, openSession(){}, deleted(){} };
  try {
    const view = await mount(h(I18nProvider, {
      persist: async (language: string) => { persisted.push(language); },
      children: h(React.Fragment, null, h(LanguageSwitcher), h(SessionView, props)),
    }));
    const socket = Socket.instances.at(-1)!;
    await act(async () => socket.open());
    await click("继续录音");
    const request = socket.sent.find(e => e.type === "start");
    await act(async () => socket.event({ type: "session.state", session_id: other.id, stream_id: "locale-stream", request_id: request.request_id, event_seq: 1, state: "recording", ready: true }));
    for (const language of ["en", "ko", "zh-CN"]) {
      const select = view.container.querySelector<HTMLSelectElement>(".language-switcher select")!;
      assert.equal(select.disabled, false);
      await act(async () => {
        select.value = language;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      assert.equal(document.documentElement.lang, language);
      assert.equal(starts, 1);
      assert.equal(stops, 0);
      assert.equal(Socket.instances.length, 1);
      assert.equal(socket.closed, false);
      assert.equal(socket.sent.filter(e => e.type === "start").length, 1);
      assert.equal(preferences.target_language, "zh-CN");
    }
    assert.deepEqual(persisted, ["en", "ko", "zh-CN"]);
    await click("停止录音");
    assert.equal(stops, 1);
    await view.render(null);
  } finally {
    AudioCapture.prototype.start = originalStart;
    AudioCapture.prototype.stop = originalStop;
  }
});

test("responsive presentation and tools keep one real-mode capture until explicit stop", async () => {
  const { AudioCapture } = await import("../src/lib/audio.ts");
  const originalStart = AudioCapture.prototype.start, originalStop = AudioCapture.prototype.stop;
  let starts = 0, stops = 0;
  AudioCapture.prototype.start = async function () { starts++; };
  AudioCapture.prototype.stop = function () { stops++; };
  const props = {session:other, preferences, onActivity(){}, refresh(){}, back(){}, notify(){}, openSession(){}, deleted(){}};
  try {
    const view = await mount(h(SessionView, props));
    const socket = Socket.instances.at(-1)!;
    await act(async () => socket.open());
    await click("继续录音");
    const request = socket.sent.find(e=>e.type === "start");
    await act(async () => socket.event({type:"session.state",session_id:other.id,stream_id:"responsive-stream",request_id:request.request_id,event_seq:1,state:"recording",ready:true}));
    assert.equal(starts,1);
    const details = view.container.querySelector<HTMLDetailsElement>('.session-details')!;
    for(const [width,height] of [[390,844],[844,390],[1024,768],[1440,900]]) {
      dom.happyDOM.setWindowSize({width,height});
      await act(async () => { window.dispatchEvent(new Event('resize')); window.dispatchEvent(new Event('orientationchange')); });
      await act(async () => { details.open=true; });
      assert.equal(button('删除会话').disabled,true);
      assert.equal(button('清空').disabled,true);
      assert.equal(button('本会话资料').disabled,true);
      assert.equal(view.container.querySelector<HTMLSelectElement>('[aria-label="语音识别模型"]')!.disabled,true);
      await click('切换侧栏');
      await click('切换专注阅读');
      await click('切换专注阅读');
      await act(async () => view.container.querySelectorAll<HTMLButtonElement>('.mobile-tabs button')[2].click());
      await act(async () => view.container.querySelectorAll<HTMLButtonElement>('.mobile-tabs button')[0].click());
      await view.render(h(SessionView,{...props,preferences:{...preferences,theme:'dark'}}));
      await act(async () => details.querySelector('summary')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
      assert.equal(details.open,false);
      assert.equal(document.activeElement,details.querySelector('summary'));
      assert.equal(Socket.instances.length,1);
      assert.equal(socket.closed,false);
      assert.equal(starts,1);
      assert.equal(stops,0);
      assert.ok(button('停止录音'));
    }
    await click('停止录音');
    assert.equal(stops,1);
    assert.equal(socket.sent.filter(e=>e.type==='start').length,1);
    assert.equal(socket.sent.filter(e=>e.type==='stop').length,1);
    await view.render(null);
    assert.equal(socket.closed,true);
  } finally {
    AudioCapture.prototype.start=originalStart;
    AudioCapture.prototype.stop=originalStop;
  }
});

test("subtitle follow skips unchanged height, follows growth and respects history reading", async () => {
  const originalRAF=window.requestAnimationFrame, originalCancel=window.cancelAnimationFrame;
  const originalObserver=globalThis.ResizeObserver,resize=new Set<()=>void>();
  globalThis.ResizeObserver=class {
    constructor(public callback:()=>void){resize.add(callback);}
    observe(){} unobserve(){} disconnect(){resize.delete(this.callback);}
  } as any;
  const frames=new Map<number,FrameRequestCallback>();let next=0;
  window.requestAnimationFrame=(fn)=>{frames.set(++next,fn);return next;};
  window.cancelAnimationFrame=(id)=>{frames.delete(id);};
  async function paint(){await act(async()=>{for(const [id,fn] of [...frames]){frames.delete(id);fn(0);}});}
  try {
    const view=await mount(h(SessionView,{session:lesson,preferences,onActivity(){},refresh(){},back(){},notify(){},openSession(){},deleted(){}}));
    const socket=Socket.instances.at(-1)!;await act(async()=>socket.open());
    const list=view.container.querySelector<HTMLElement>('.subtitle-list')!;
    let height=1000,top=800,scrolls=0;
    Object.defineProperties(list,{scrollHeight:{configurable:true,get:()=>height},clientHeight:{configurable:true,get:()=>200},scrollTop:{configurable:true,get:()=>top,set:v=>{top=v;}}});
    list.scrollTo=((options:ScrollToOptions)=>{scrolls++;top=options.top!;}) as typeof list.scrollTo;
    const source={session_id:lesson.id,stream_id:'stream',sentence_id:'follow',source_revision:1,event_seq:1,type:'transcript.final',text:'source',event_id:'source'};
    await act(async()=>socket.event(source));await paint();scrolls=0;
    for(let i=0;i<20;i++){
      await act(async()=>socket.event({...source,type:'translation.partial',event_id:`mt-${i}`,event_seq:i+2,source_status:'final',translation:'译文'.repeat(i+1)}));
      await paint();
    }
    console.log({unchangedHeightScrolls:scrolls});assert.equal(scrolls,0);
    height=1100;
    for(const callback of resize){callback();callback();}
    assert.equal(frames.size,1);await paint();assert.equal(scrolls,1);
    await act(async()=>socket.event({...source,type:'translation.final',event_id:'done',event_seq:30,translation_revision:1,translation:'完整译文'}));await paint();
    assert.equal(scrolls,1);assert.equal(top,900);
    await act(async()=>{top=0;list.dispatchEvent(new Event('scroll'));});
    height=1200;
    await act(async()=>socket.event({...source,sentence_id:'next',event_id:'next',event_seq:31}));await paint();
    assert.equal(scrolls,1);assert.equal(top,0);
    await click('回到最新');await paint();assert.equal(top,1000);
    await view.render(null);assert.equal(frames.size,0);assert.equal(resize.size,0);
  } finally {window.requestAnimationFrame=originalRAF;window.cancelAnimationFrame=originalCancel;globalThis.ResizeObserver=originalObserver;}
});

test("partial source has no translation placeholder and formal errors do not stop capture", async () => {
  const view = await mount(h(SessionView, { session: lesson, preferences,
    onActivity() {}, refresh() {}, back() {}, notify() {}, openSession() {}, deleted() {} }));
  const socket = Socket.instances.at(-1)!;
  await act(async () => socket.open());
  await click("开始模拟");
  const request = socket.sent.find(x => x.type === "start");
  const base = { session_id: lesson.id, stream_id: "s", sentence_id: "1", source_revision: 1,
    translation_revision: 1, start_ms: 0, end_ms: 1000, mode: "demo" };
  await act(async () => socket.event({ ...base, type: "session.state", request_id: request.request_id,
    state: "recording", ready: true, event_id: "ready", event_seq: 1 }));
  await act(async () => socket.event({ ...base, type: "transcript.partial", event_id: "p", event_seq: 0, text: "오늘 RAG" }));
  assert.match(view.container.querySelector(".source-text")?.textContent ?? "", /오늘 RAG/);
  assert.equal(view.container.querySelector(".translation-text"), null);
  await click("隐藏原文");
  assert.equal(view.container.querySelector(".subtitle-segment"), null);
  assert.match(view.container.querySelector(".subtitle-list")?.textContent ?? "", /识别中/);
  await act(async () => socket.event({ ...base, type: "transcript.final", event_id: "f", event_seq: 2, text: "오늘 RAG." }));
  assert.match(view.container.querySelector(".translation-text")?.textContent ?? "", /等待翻译/);
  await act(async () => socket.event({ ...base, type: "translation.started", event_id: "mt-start", event_seq: 3 }));
  assert.match(view.container.querySelector(".translation-text")?.textContent ?? "", /正在翻译/);
  await act(async () => socket.event({ ...base, type: "processing.failed", event_id: "mt-failed",
    event_seq: 4, task_kind: "translate", message: "mock failure" }));
  assert.match(view.container.querySelector(".translation-text")?.textContent ?? "", /翻译失败/);
  assert.equal(socket.sent.filter(x => x.type === "stop").length, 0);
});

test("App ignores stale session reads and restores hash when back navigation is blocked by capture", async () => {
  let release: (data: Response) => void = () => {};
  const normal = globalThis.fetch;
  globalThis.fetch = async (url, init) =>
    String(url).endsWith("/sessions/other")
      ? new Promise<Response>((r) => {
          release = r;
        })
      : normal(url, init);
  const view = await mount(h(App));
  const rows =
    view.container.querySelectorAll<HTMLButtonElement>(".session-row");
  await act(async () => rows[1].click());
  await click("资料库");
  await act(async () => release(json(other)));
  assert.ok(view.container.querySelector(".library"));
  assert.ok(!view.container.querySelector(".session-view"));
  await act(async () => {
    dom.location.hash = "session/lesson";
    dom.dispatchEvent(new dom.Event("hashchange"));
  });
  const socket = Socket.instances.at(-1)!;
  await act(async () => socket.open());
  await click("开始模拟");
  await act(async () => {
    dom.location.hash = "settings";
    dom.dispatchEvent(new dom.Event("hashchange"));
  });
  assert.equal(dom.location.hash, "#session/lesson");
  assert.ok(view.container.querySelector(".session-view"));
  assert.equal(button("资料库").disabled, true);
});
