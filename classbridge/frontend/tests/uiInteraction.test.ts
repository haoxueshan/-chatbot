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
const { Chat } = await import("../src/components/Chat.tsx");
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
    assert.equal(view.container.querySelector(".session-recognition-language"),null);
    assert.match(view.container.querySelector(".session-reading-meta")!.textContent!,/本次识别 · ko \/ en/);
    await click("停止录音");
    const diagnostics={received_audio_ms:1000,sent_audio_ms:900,queued_audio_ms:20,outstanding_audio_ms:100,
      server_queue_max_ms:8000,last_audio_age_ms:20,last_transcript_age_ms:20,input_dbfs:-25,transcript_events:1,
      finalization_phase:"ARCHIVE_COMMIT",archive_state:"COMMITTING",asr_state:"DRAINING",asr_model:"qwen-audio-3.1-asr-flash-streaming"};
    await act(async()=>socket.event({type:"capture.health",session_id:other.id,stream_id:"capture-one",request_id:request,event_seq:0,diagnostics}));
    assert.equal(button("正在保存录音文件").disabled,true);
    assert.ok(view.container.textContent?.includes("旧录音仍在收尾"));
    const diagnosticsPanel = view.container.querySelector<HTMLDetailsElement>(".capture-disclosure")!;
    assert.equal(diagnosticsPanel.open, false);
    await act(async()=>socket.event({type:"session.state",session_id:other.id,stream_id:"capture-one",request_id:request,event_seq:2,
      state:"stopped",captured_ms:1000,diagnostics:{...diagnostics,finalization_phase:"DONE",archive_state:"SAVED",capture_state:"STOPPED",
        asr_finalization_code:"asr_final_missing",asr_unconfirmed_sentences:5,empty_final_events:9,asr_empty_final_unconfirmed_sentences:3}}));
    assert.equal(button("继续录音").disabled,false);
    assert.ok(view.container.textContent?.includes("录音文件已确认保存"));
    assert.ok(view.container.textContent?.includes("qwen-audio-3.1-asr-flash-streaming"));
    assert.equal(diagnosticsPanel.open, false);
    assert.match(diagnosticsPanel.querySelector("summary [role=alert]")!.textContent!, /有原文待确认/);
    assert.match(diagnosticsPanel.querySelector(".capture-disclosure-body > [role=status]")!.textContent!,/5 个原文片段.*3 个片段收到空白定稿/);
    await click("继续录音");
    await act(async()=>socket.event({type:"capture.health",session_id:other.id,stream_id:"capture-one",request_id:request,event_seq:0,
      diagnostics:{...diagnostics,first_failure_code:"old-failure"}}));
    assert.ok(!view.container.textContent?.includes("old-failure"));
    await view.render(null);
  } finally {AudioCapture.prototype.start=originalStart;AudioCapture.prototype.stop=originalStop;}
});

test("session recognition language saves only that preference before allowing the next recording", async () => {
  const fallback = globalThis.fetch;
  const payloads: unknown[] = [];
  let finishSave!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finishSave = resolve; });
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/settings") && init?.method === "PATCH") {
      payloads.push(JSON.parse(String(init.body)));
      return pending;
    }
    if (String(url).endsWith("/settings")) return json({ ...preferences, asr_language_mode: "ko_en" });
    if (String(url).includes("/sessions/other")) return json({ ...other, target_language: "ko" });
    return fallback(url, init);
  };
  dom.history.replaceState(null, "", "/#session/other");
  const view = await mount(h(App));
  const socket = Socket.instances.at(-1)!;
  await act(async () => socket.open());
  const recognition = () => view.container.querySelector<HTMLSelectElement>(".session-recognition-language select")!;
  assert.equal(recognition().value, "ko_en");
  assert.match(view.container.querySelector(".session-reading-meta")!.textContent!, /翻译目标 · 韩语/);
  await act(async () => {
    recognition().value = "zh";
    recognition().dispatchEvent(new dom.Event("change", { bubbles: true }));
  });
  assert.deepEqual(payloads, [{ asr_language_mode: "zh" }]);
  assert.equal(button("继续录音").disabled, true);
  await act(async () => finishSave(json({ ...preferences, asr_language_mode: "zh" })));
  assert.equal(recognition().value, "zh");
  assert.equal(button("继续录音").disabled, false);
  assert.equal(Socket.instances.length, 1);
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
  target_language: "zh-CN",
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

test("registration and forced password change use fresh limits in Chinese, English and Korean", async () => {
  const { Login } = await import("../src/components/Login.tsx");
  const { AccountSettings } = await import("../src/components/AccountSettings.tsx");
  const { I18nProvider } = await import("../src/i18n/I18nProvider.tsx");
  const policy = { enabled: true, username_min_length: 3, username_max_length: 32,
    password_min_length: 8, password_max_length: 64 };
  const user = { id: "student", username: "student", status: "active" as const, must_change_password: true,
    created_at: "2026-11-02T00:00:00Z", last_login_at: null };
  const calls: Array<[string, unknown]> = [];
  const signedOut: string[] = [];
  const legacy = "L".repeat(100);
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith("/registration-policy")) {
      assert.equal(init?.cache, "no-store");
      return json(policy);
    }
    calls.push([path, JSON.parse(String(init?.body))]);
    return json(user);
  };
  const view = await mount(h(I18nProvider, { children: h(Login, { done() {} }) }));
  const language = async (value: string) => {
    const select = view.container.querySelector<HTMLSelectElement>(".language-switcher select")!;
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const input = async (selector: string, value: string) => {
    const field = view.container.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const submit = async () => act(async () => {
    view.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  const checkLanguages = async (id: string) => {
    for (const [locale, message] of [
      ["en", "Use 8–64 characters for your password."],
      ["ko", "비밀번호는 8~64자로 입력하세요."],
      ["zh-CN", "密码须为 8–64 个字符。"],
    ]) {
      await language(locale);
      assert.equal(view.container.querySelector(`#${id}`)?.textContent, message);
      assert.equal(view.container.querySelector('[role="alert"]')?.textContent, message);
    }
    assert.equal(view.container.querySelectorAll(`input[aria-describedby="${id}"]`).length, 2);
  };

  await language("zh-CN");
  await input('input[autocomplete="username"]', user.username);
  await input('input[autocomplete="current-password"]', legacy);
  await submit();
  assert.deepEqual(calls.shift(), ["/api/auth/login", { username: user.username, password: legacy }]);
  await click("没有账户？立即注册");
  await input('input[autocomplete="new-password"]', "x".repeat(65));
  await submit();
  await checkLanguages("registration-password-rule");
  assert.deepEqual(calls, []);
  await input('input[autocomplete="new-password"]', "x".repeat(8));
  await input('label:last-of-type input[autocomplete="new-password"]', "x".repeat(8));
  await submit();
  assert.deepEqual(calls.shift(), ["/api/auth/register", { username: user.username, password: "x".repeat(8) }]);

  await view.render(h(I18nProvider, { children: h(AccountSettings, {
    user, close() {}, logout() {}, onSignedOut: message => signedOut.push(message),
  }) }));
  await input('input[autocomplete="current-password"]', legacy);
  await input('input[autocomplete="new-password"]', "y".repeat(7));
  await submit();
  await checkLanguages("account-password-rule");
  assert.deepEqual(calls, []);

  policy.password_min_length = 9;
  policy.password_max_length = 80;
  const next = "y".repeat(80);
  await input('input[autocomplete="new-password"]', next);
  await input('label:last-of-type input[autocomplete="new-password"]', next);
  await submit();
  assert.equal(view.container.querySelector("#account-password-rule")?.textContent, "密码须为 9–80 个字符。");
  assert.deepEqual(calls, [["/api/auth/change-password", { current_password: legacy, new_password: next }]]);
  assert.deepEqual(signedOut, ["account.passwordChanged"]);
});

test("Q&A posts immediately, guards duplicate submits and retries the same bubble", async () => {
  const calls: any[] = [];
  const queue: Array<(response: Response) => void> = [];
  globalThis.fetch = async (_url, init) => {
    if (init?.method !== "POST") return json([]);
    calls.push(JSON.parse(String(init.body)));
    return new Promise<Response>(resolve => queue.push(resolve));
  };
  const view = await mount(h(Chat, {sessionId:"lesson",mode:"demo",onCitation(){}}));
  const input = view.container.querySelector("textarea")!;
  const form = view.container.querySelector("form")!;
  const type = (value: string) => {
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles:true }));
  };
  const enter = (isComposing = false) => input.dispatchEvent(new dom.KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true, isComposing }));
  const submit = () => form.dispatchEvent(new dom.Event("submit", { bubbles:true, cancelable:true }));
  await act(async () => { type("  "); submit(); });
  assert.equal(calls.length, 0);
  await act(async () => { type("  关键结论是什么？ "); enter(true); });
  assert.equal(calls.length, 0);
  await act(async () => { enter(); submit(); });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].question, "关键结论是什么？");
  assert.equal(view.container.querySelector(".user-bubble")!.textContent, "关键结论是什么？");
  assert.match(view.container.querySelector(".chat-working")!.textContent!, /等待回答/);
  await act(async () => type("接下来要问什么？"));
  await act(async () => queue.shift()!(new Response("offline", {status:503})));
  assert.equal(input.value, "接下来要问什么？");
  assert.match(view.container.querySelector(".chat-failure")!.textContent!, /回答失败/);
  const existing = view.container.querySelector(".chat-turn");
  await click("重试", view.container);
  assert.equal(view.container.querySelector(".chat-turn"), existing);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  await act(async () => queue.shift()!(json({id:"saved",answer:"**结论**",mode:"demo",citations:[]})));
  await act(async () => { await import("react-markdown"); });
  assert.equal(view.container.querySelector(".answer-text strong")!.textContent, "结论");
  assert.equal(view.container.querySelectorAll(".user-bubble").length, 1);
  assert.equal(input.value, "接下来要问什么？");
  const actions = view.container.querySelector<HTMLDetailsElement>(".chat-actions")!;
  await act(async () => { actions.open = true; });
  await click("用当前检索范围重新回答", view.container);
  assert.equal(calls.length, 3);
  assert.equal(view.container.querySelectorAll(".user-bubble").length, 2);
  assert.equal(input.value, "接下来要问什么？");
  await act(async () => queue.shift()!(json({id:"new",answer:"另一条历史记录",mode:"demo",citations:[]})));
  assert.equal(view.container.querySelectorAll(".answer-text").length, 2);
});

for (const order of ["history-first", "post-first"] as const) test("Q&A keeps live posts and independent reference disclosures with " + order, async () => {
  let history!: (response: Response) => void;
  let post!: (response: Response) => void;
  globalThis.fetch = async (_url, init) => new Promise<Response>(resolve => {
    if (init?.method === "POST") post = resolve;
    else history = resolve;
  });
  const source = {id:"citation",kind:"sentence",session_id:"lesson",sentence_id:"one",source_revision:7,quote:"可靠的原文"};
  const locations: unknown[] = [];
  const view = await mount(h(Chat, { sessionId:"lesson",mode:"demo",onCitation(citation: unknown){locations.push(citation);} }));
  await click("刚才的核心观点是什么？", view.container);
  assert.equal(view.container.querySelector<HTMLTextAreaElement>(".chat-compose textarea")!.value, "刚才的核心观点是什么？");
  assert.equal(view.container.querySelectorAll(".chat-turn").length, 0);
  await act(async () => view.container.querySelector<HTMLFormElement>(".chat-compose")!
    .dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
  const pending = view.container.querySelector(".chat-turn");
  const reply = { id:"current", question:"刚才的核心观点是什么？", answer:"**可信的文字**\n\n<img onerror='bad'>\n\n![remote](https://example.invalid/pixel)\n\n[unsafe](javascript:bad)", mode:"demo", citations:[source] };
  const older = { ...reply, id:"older", question:"历史问题" };
  if (order === "history-first") {
    await act(async () => history(json([older, reply])));
    assert.equal(view.container.querySelectorAll(".chat-turn").length, 1);
    await act(async () => post(json(reply)));
  } else {
    await act(async () => post(json(reply)));
    await act(async () => history(json([older])));
  }
  await act(async () => { await import("react-markdown"); });
  assert.equal(view.container.querySelectorAll(".chat-turn").length, 2);
  assert.equal(view.container.querySelector(".chat-turn:last-child"), pending);
  assert.equal(view.container.querySelectorAll(".answer-text img").length, 0);
  assert.ok(!view.container.querySelector(".answer-text a")?.getAttribute("href")?.startsWith("javascript:"));
  const refs = Array.from(view.container.querySelectorAll<HTMLDetailsElement>(".chat-references"));
  assert.deepEqual(refs.map(details => details.open), [false, false]);
  await act(async () => { refs[0].open = true; refs[0].querySelector("button")!.click(); });
  assert.deepEqual(locations, [source]);
  const options = view.container.querySelector<HTMLSelectElement>(".chat-scope select")!;
  await act(async () => { options.value = "history"; options.dispatchEvent(new dom.Event("change", { bubbles:true })); });
  assert.deepEqual(refs.map(details => details.open), [true, false]);
  assert.match(refs[0].querySelector("summary")!.textContent!, /参考来源（1）/);
  assert.ok(!refs[0].textContent!.includes("v7"));
});

test("document scope distinguishes loading, failure, empty and unready documents", async () => {
  const loads: Array<(response: Response) => void> = [];
  const posts: unknown[] = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") { posts.push(init.body); return json({}); }
    if (String(url).endsWith("/documents")) return new Promise<Response>(resolve => loads.push(resolve));
    return json([]);
  };
  const view = await mount(h(Chat, { sessionId:"lesson",mode:"demo",onCitation(){} }));
  const scope = view.container.querySelector<HTMLSelectElement>(".chat-scope select")!;
  assert.equal(scope.options.length, 4);
  assert.equal(loads.length, 0);
  await act(async () => { scope.value = "documents"; scope.dispatchEvent(new dom.Event("change", {bubbles:true})); });
  assert.match(view.container.querySelector(".doc-picks")!.textContent!, /加载资料/);
  await act(async () => loads.shift()!(new Response("offline", {status:503})));
  assert.match(view.container.querySelector(".doc-picks [role=alert]")!.textContent!, /资料加载失败/);
  await click("重试", view.container);
  await act(async () => loads.shift()!(json([{id:"queued",name:"处理中.pdf",status:"parsing"}, {id:"ready",name:"项目.pdf",status:"ready_keyword"}])));
  const choices = Array.from(view.container.querySelectorAll<HTMLInputElement>(".doc-picks input"));
  assert.deepEqual(choices.map(input => input.disabled), [true, false]);
  const input = view.container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "问题");
    input.dispatchEvent(new dom.Event("input", {bubbles:true}));
    input.dispatchEvent(new dom.KeyboardEvent("keydown", {key:"Enter",bubbles:true,cancelable:true}));
  });
  assert.equal(posts.length, 0);
  assert.match(view.container.querySelector(".chat-compose [role=alert]")!.textContent!, /已处理的参考资料/);
  await act(async () => choices[1].click());
  assert.match(view.container.querySelector(".chat-documents summary")!.textContent!, /已选资料（1）/);
  await view.render(null);
  const empty = await mount(h(Chat, { sessionId:"lesson",mode:"demo",onCitation(){} }));
  await act(async () => {
    const select = empty.container.querySelector<HTMLSelectElement>("select")!;
    select.value = "documents";
    select.dispatchEvent(new dom.Event("change", {bubbles:true}));
  });
  await act(async () => loads.shift()!(json([])));
  assert.match(empty.container.querySelector(".doc-picks")!.textContent!, /暂无资料/);
});
function setupApi() {
  globalThis.fetch = async (url) =>
    json(
      String(url).endsWith('/asr/profiles') ? [{id:'asr-default',provider:'aliyun',model_id:'qwen-test',display_name:'Mock Qwen',enabled:true,is_default:true,language_hints:null,provider_options:{},credential_ref:'DASHSCOPE_API_KEY',validation:{valid:true,code:'configured_unverified',message:'Mock configuration'}}] :
      String(url).includes("auth/me")
        ? { id: "u", username: "test" }
        : String(url).endsWith("/settings")
          ? preferences
          : /\/sessions(?:\?|$)/.test(String(url))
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

test("session metadata reads coalesce and a sequence gap restores subtitles without reconnecting", async () => {
  const fallback = globalThis.fetch;
  let statusReads = 0, snapshots = 0, preferenceReads = 0;
  let finishStatus!: (response: Response) => void;
  const original = { sentence_id: "before-clear", stream_id: "old", start_ms: 0, end_ms: 500,
    source_revision: 1, source_status: "final", status: "final", text: "清空前的字幕" };
  const restored = { ...original, sentence_id: "restored", stream_id: "new", text: "补回的字幕" };
  const fresh = { ...restored, sentence_id: "fresh", start_ms: 1000, end_ms: 1500, text: "新的实时字幕" };
  globalThis.fetch = async (url, init) => {
    const path = String(url).split("?")[0];
    if (path.endsWith("/settings")) preferenceReads++;
    if (path.endsWith("/sessions/other/status")) {
      statusReads++;
      return new Promise<Response>(resolve => { finishStatus = resolve; });
    }
    if (path.endsWith("/sessions/other")) {
      snapshots++;
      return json(snapshots === 1 ? { ...other, event_seq: 1, segments: [original] }
        : { ...other, event_seq: 5, cleared_seq: 3, segments: [restored, fresh] });
    }
    return fallback(url, init);
  };
  dom.history.replaceState(null, "", "/#session/other");
  const view = await mount(h(App));
  const socket = Socket.instances.at(-1)!;
  assert.equal(snapshots, 1, "one detail read on initial navigation");
  assert.equal(preferenceReads, 1, "account language and preferences share one read");
  assert.match(socket.url, /after_seq=1/);
  await act(async () => {
    socket.open();
    socket.event({ type: "session.state", event_seq: 2, event_id: "state", session_id: "other", state: "stopped" });
    socket.event({ type: "session.state", event_seq: 0, event_id: "status", session_id: "other", state: "stopped" });
  });
  assert.equal(snapshots, 1);
  assert.equal(statusReads, 1);
  await act(async () => finishStatus(json({ id: "other", event_seq: 5, captured_ms: 1200 })));
  assert.match(view.container.textContent!, /清空前的字幕/);
  await act(async () => socket.event({ ...fresh, type: "transcript.final", event_seq: 5, event_id: "new", session_id: "other" }));
  assert.equal(snapshots, 2);
  assert.equal(Socket.instances.length, 1);
  assert.match(view.container.textContent!, /补回的字幕/);
  assert.match(view.container.textContent!, /新的实时字幕/);
  assert.doesNotMatch(view.container.textContent!, /清空前的字幕/);
  await act(async () => socket.event({ type: "session.state", event_seq: 0, event_id: "waiting",
    session_id: "other", state: "recording" }));
  assert.equal(statusReads, 2);
  await act(async () => finishStatus(new Response('{"detail":"expired"}', { status: 401 })));
  assert.equal(socket.closed, false, "background HTTP errors cannot close the capture socket");
});

test("subtitle presets preserve input languages and current time and scroll settings", async () => {
  const { applySubtitlePreset, initialDisplayDefaults } = await import("../src/lib/subtitleLayout");
  const targets = ["ko", "en", "ja"] as const;
  const display = { ...initialDisplayDefaults, source: true, active: "source" as const, ratios: {},
    hidden: ["ko" as const], reading: { source: { size: 22, time: false } }, sync: true };
  const split = applySubtitlePreset(display, "bilingual", [...targets], "en")!;
  assert.deepEqual(split.hidden, ["ko", "ja"]);
  assert.equal(split.reading, display.reading);
  assert.equal(split.sync, true);
  assert.deepEqual(targets, ["ko", "en", "ja"]);
  assert.equal(applySubtitlePreset(display, "translation", []), null);
  const projection = applySubtitlePreset(display, "projection", [...targets])!;
  assert.equal(projection.reading.source?.size, 32);
  assert.equal(projection.reading.source?.time, false);
  assert.equal(display.reading.source.size, 22);
});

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
  const details = view.container.querySelector<HTMLDetailsElement>('[data-subtitle-panel="translation:ar"] .segment-details')!;
  assert.equal(details.open, false);
  assert.match(details.textContent!, /原文已定稿.*阿拉伯语翻译已完成/);
  assert.equal(view.container.querySelector(".segment-status"), null);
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

test("library polls only while a document is processing and unmount clears the interval", async () => {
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
    const idle = await mount(h(Library, { notify() {} }));
    assert.equal(pending.size, 0);
    await idle.render(null);
    const fallback = globalThis.fetch;
    globalThis.fetch = async (url, init) => String(url).endsWith("/documents")
      ? json([{ id: "processing", filename: "notes.pdf", status: "parsing" }])
      : fallback(url, init);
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

test("topbar theme callback and offline state, account menu disabled during capture", async () => {
  let toggles = 0,
    accountOpens = 0;
  const props = {
    title: "工作台",
    dark: false,
    toggle: () => toggles++,
    openAccount: () => accountOpens++,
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
  await click("账户菜单");
  assert.equal(toggles, 1);
  assert.equal(accountOpens, 0);
  assert.match(view.container.textContent!, /网络离线/);
  await view.render(h(Titlebar, { ...props, dark: true, disabled: false }));
  await click("账户菜单");
  assert.equal(accountOpens, 1);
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
  assert.match(view.container.textContent!, /2[ \u00a0]*分钟/);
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
  assert.equal(view.container.querySelector(".session-select"), null);
  await click("批量选择", view.container);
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
  await view.render(null);
  await view.render(h(FolderNavigation, props));
  assert.equal(button("展开文件夹").getAttribute("aria-expanded"),"false");
  await click("展开文件夹");await click("未分类");
  assert.deepEqual(calls,["unfiled"]);
  await view.render(h(FolderNavigation,{...props,disabled:true}));
  assert.equal(button("韩英课程").disabled,true);assert.equal(button("管理文件夹").disabled,true);
});

test("recent sessions and folders keep independent preferences across sidebar remounts", async () => {
  const selects: string[] = [];
  const props = { page: "home", sessions: [lesson], disabled: false, navigate(){}, create(){},
    select: (session: typeof lesson) => selects.push(session.id),
    folderNavigation: {folders: [], selected: "", select(){}, manage: () => selects.push("manage")} };
  const view = await mount(h(Sidebar, props));
  const recent = () => view.container.querySelector<HTMLButtonElement>(".sidebar-recent-toggle")!;
  await act(async () => recent().click());
  assert.equal(recent().getAttribute("aria-expanded"), "false");
  assert.equal(button("收起文件夹").getAttribute("aria-expanded"), "true");
  await view.render(null);
  await view.render(h(Sidebar, props));
  assert.equal(view.container.querySelector<HTMLElement>(".recent-nav")!.hidden, true);
  await click("管理文件夹");
  await act(async () => recent().click());
  await act(async () => view.container.querySelector<HTMLButtonElement>(".recent-item")!.click());
  assert.deepEqual(selects, ["manage", lesson.id]);
});

test("a stage update does not collapse the stage or subsection being read", async () => {
  const source = { sentence_id: "s", source_revision: 1, session_id: lesson.id };
  const stage = (id: string) => ({ id, topic: id, summary: id, knowledge_points: [{ text: "detail", sources: [source] }],
    terms: ["term"], decisions: [], action_items: [], source_sentence_ids: ["s"], sources: [source] });
  const props = { preferences, onActivity(){}, refresh(){}, back(){}, notify(){}, openSession(){}, deleted(){}, async saveRecognitionLanguage(){} };
  const session = { ...lesson, stages: [stage("first"), stage("second")] };
  const view = await mount(h(SessionView, { ...props, session }));
  const cards = () => Array.from(view.container.querySelectorAll<HTMLDetailsElement>("details.stage-card"));
  const setOpen = async (details: HTMLDetailsElement, open: boolean) => act(async () => {
    details.open = open;
    details.dispatchEvent(new dom.Event("toggle"));
  });
  assert.deepEqual(cards().map(card => card.open), [false, true]);
  await setOpen(cards()[0], true);
  const knowledge = cards()[0].querySelector<HTMLDetailsElement>(".stage-items")!;
  await setOpen(knowledge, true);
  assert.equal(cards()[0].querySelectorAll(".source-chips button").length, 1);
  assert.match(cards()[0].querySelector(".stage-sources > summary")!.textContent!, /引用来源（1）/);
  await setOpen(cards()[1], false);
  await view.render(h(SessionView, { ...props, session: { ...session, stages: [...session.stages, stage("third")] } }));
  assert.deepEqual(cards().map(card => card.open), [true, false, true]);
  assert.equal(cards()[0].querySelector<HTMLDetailsElement>(".stage-items")!.open, true);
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
  assert.equal(details.open,false);
  details.open=true;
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

test("system settings distinguish saved capture diagnostics from live API state", async () => {
  const fallback = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).endsWith("/health")
    ? json({ version: "1.0.0", database: "connected", task_mode: "local" }) : fallback(url, init);
  const view = await mount(h(Settings, { preferences, save: async () => {}, lastDiagnostic: {
    event_seq: 1, event_id: "last", session_id: lesson.id, type: "session.state",
    diagnostics: { received_audio_ms: 600, sent_audio_ms: 600, queued_audio_ms: 0, last_audio_age_ms: null,
      last_transcript_age_ms: 25, input_dbfs: -24, transcript_events: 4, source_lookup_p95_ms: 3.4 },
  } }));
  const system = view.container.querySelector("#settings-services")!;
  assert.match(system.textContent!, /可达/);
  assert.match(system.textContent!, /已保存的采集快照/);
  assert.match(system.querySelector(".capture-diagnostics")!.textContent!, /3\.4 ms/);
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

test("Chinese recognition can be saved independently of a Korean translation target", async () => {
  let saved: any;
  const view = await mount(h(Settings, { preferences: { ...preferences, target_language: "ko" },
    save: async value => { saved = value; } }));
  const recognition = view.container.querySelector<HTMLSelectElement>('select[aria-label="语音识别语言提示"]');
  assert.ok(recognition);
  await act(async () => {
    recognition.value = "zh";
    recognition.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("保存偏好");
  assert.equal(saved.asr_language_mode, "zh");
  assert.equal(saved.target_language, "ko");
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
      assert.equal(button('重置会话内容').disabled,true);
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
    assert.equal(frames.size,2);await paint();assert.equal(scrolls,1);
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
  assert.equal(view.container.querySelector("[data-subtitle-panel=source]"), null);
  assert.equal(view.container.querySelector(".subtitle-segment"), null);
  assert.match(view.container.querySelector(".language-subtitle-list")?.textContent ?? "", /等待正式原文/);
  await act(async () => socket.event({ ...base, type: "transcript.final", event_id: "f", event_seq: 2, text: "오늘 RAG." }));
  assert.match(view.container.querySelector(".translation-status")?.textContent ?? "", /等待翻译/);
  await act(async () => socket.event({ ...base, type: "translation.started", event_id: "mt-start", event_seq: 3 }));
  assert.match(view.container.querySelector(".translation-status")?.textContent ?? "", /正在翻译/);
  await act(async () => socket.event({ ...base, type: "processing.failed", event_id: "mt-failed",
    event_seq: 4, task_kind: "translate", message: "mock failure" }));
  assert.match(view.container.querySelector(".translation-status")?.textContent ?? "", /翻译失败/);
  assert.equal(socket.sent.filter(x => x.type === "stop").length, 0);
});

test("subtitle controls retain live translations and capture identity through CSS fullscreen", async () => {
  const session = { ...lesson, id: "p7-capture", target_language: null, target_languages: ["zh-CN", "en"] };
  const view = await mount(h(SessionView, { session, preferences,
    onActivity() {}, refresh() {}, back() {}, notify() {}, openSession() {}, deleted() {} }));
  const socket = Socket.instances.at(-1)!;
  await act(async () => socket.open());
  await click("开始模拟");
  const start = socket.sent.find(item => item.type === "start");
  const base = { session_id: session.id, stream_id: "p7", sentence_id: "p7-final",
    source_revision: 1, translation_revision: 1, start_ms: 0, end_ms: 1500, mode: "demo" };
  await act(async () => socket.event({ ...base, type: "session.state", event_id: "p7-ready",
    state: "recording", ready: true, request_id: start.request_id, event_seq: 1, target_languages: ["zh-CN", "en"] }));
  const workspace = view.container.querySelector<HTMLElement>(".subtitle-workspace")!;
  const pane = (id: string) => workspace.querySelector(`[data-subtitle-panel="${id}"]`);
  const native = workspace.requestFullscreen;
  workspace.requestFullscreen = async () => { throw Error("denied by test browser"); };
  await click("隐藏原文", workspace);
  await click("全屏", workspace);
  assert.equal(workspace.dataset.fullscreen, "css");
  assert.equal(pane("source"), null);
  await act(async () => {
    socket.event({ ...base, type: "transcript.final", text: "원문", event_seq: 2, event_id: "p7-original" });
    socket.event({ ...base, type: "translation.final", translation: "Final English", target_language: "en", event_seq: 3, event_id: "p7-en" });
    socket.event({ ...base, type: "processing.failed", message: "timeout", task_kind: "translate", target_language: "zh-CN", event_seq: 4, event_id: "p7-zh" });
  });
  assert.match(pane("translation:en")!.textContent!, /Final English/);
  assert.match(pane("translation:zh-CN")!.textContent!, /翻译失败/);
  await click("显示原文", workspace);
  assert.match(pane("source")!.textContent!, /원문/);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(workspace.dataset.fullscreen, undefined);
  assert.equal(pane("source"), null);
  assert.match(pane("translation:en")!.textContent!, /Final English/);
  assert.equal(Socket.instances.length, 1);
  assert.equal(socket.sent.filter(item => item.type === "start").length, 1);
  assert.equal(socket.sent.filter(item => item.type === "stop").length, 0);
  workspace.requestFullscreen = native;
  await view.render(null);
  dom.localStorage.removeItem("classbridge.subtitles.v1:p7-capture");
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
