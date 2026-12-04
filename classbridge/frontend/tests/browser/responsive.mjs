// Real Chromium layout audit. All business HTTP / WebSockets are isolated mocks.
// PLAYWRIGHT_MODULE may point to an existing playwright-core installation.
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const phase = process.argv[2] || 'after';
const output = resolve(process.env.AUDIT_OUTPUT || '../docs/screenshots/responsive');
await mkdir(output, { recursive: true });
const preferences = { theme: 'light', subtitle_size: 24, show_original: true, retain_audio: false,
  audio_retention_days: 7, terms: [], target_language: 'zh-CN', asr_language_mode: 'auto' };
const sentences = [
  ['오늘은 인공지능을 공부합니다. 데이터와 모델의 관계를 살펴봅시다.', '今天学习人工智能。我们将一起探讨数据与模型之间的关系。'],
  ['A model learns patterns from examples, but correlation is not causation.', '模型从示例中学习规律，但相关性并不意味着因果关系。'],
  ['작업 기억은 정보를 잠시 유지하고 처리하는 능력입니다.', '工作记忆指短暂保存信息并对其进行处理的能力。'],
];
const lesson = { id: 'responsive-fixture', title: '模拟验收 · 韩英课堂与人工智能基础', kind: 'classroom', mode: 'demo',
  status: 'idle', retain_audio: false, duration_ms: 90000, captured_ms: 60000, created_at: '2026-11-10T00:00:00Z',
  target_language: 'zh-CN', stages: [], segments: Array.from({length: 30}, (_, i) => ({
    sentence_id: `sentence-${i}`, stream_id: 'fixture-stream', source_revision: 1, translation_revision: 1,
    start_ms: i * 3000, end_ms: i * 3000 + 2500, text: sentences[i % 3][0], translation: sentences[i % 3][1],
    source_status: 'final', translation_status: 'final', source_final: true, translation_final: true,
    status: 'final', mode: 'demo', target_language: 'zh-CN',
  })) };
const documents = [{ id: 'fixture-document', filename: '模拟资料_인공지능_人工智能课堂讲义_very-long-filename.pdf', status: 'ready', index_status: 'ready', index_mode: 'demo', page_count: 2, version: 1, chunks: [{id:'c1', page:1, text: '模拟讲义内容。'.repeat(100)}] }];
const folders = [{id: 'fixture-folder', name: '模拟课程', session_count: 1, created_at: lesson.created_at, updated_at: lesson.created_at}];
const requestLog = [];
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
await context.route('**/api/**', async route => {
  const {pathname: path, searchParams} = new URL(route.request().url());
  const {segments, unconfirmed_segments, gaps, ...lessonStatus} = lesson;
  if (path.endsWith('/settings') && route.request().method() !== 'GET') Object.assign(preferences,route.request().postDataJSON());
  const data = path.endsWith('/auth/me') ? { id:'fixture-user', username:'模拟验收' }
    : path.endsWith('/settings') ? preferences
    : path.endsWith('/session-folders') ? folders
    : path.endsWith('/sessions') ? (searchParams.get('view') === 'navigation' ? {pinned: [], recent: [lessonStatus]}
      : searchParams.get('view') === 'workspace' ? {items: [lessonStatus], captured_ms: lessonStatus.captured_ms, total: 1, real: 0, next_offset: null}
      : [lessonStatus])
    : path.endsWith('/versions/sentence-18') ? [{text:'原始版本证据仍可追溯',source_revision:1}]
    : path.endsWith(`/sessions/${lesson.id}`) ? lesson
    : path.endsWith(`/sessions/${lesson.id}/status`) ? lessonStatus
    : path.endsWith('/documents/fixture-document') ? documents[0]
    : path.endsWith('/documents') ? documents
    : path.endsWith('/chat') ? [{question:'模拟：课堂重点是什么？', answer:'模拟回答：原始证据和相关性需要区分。 ' + 'https://example.invalid/'.repeat(12) + '\nمرحبا بكم في المحاضرة. 한국어와 English 混排。', mode:'demo', citations:[]}] : [];
  const body = JSON.stringify(data);
  requestLog.push({path, query: searchParams.toString(), bytes: Buffer.byteLength(body)});
  await route.fulfill({ status:200, contentType:'application/json', body });
});
await context.addInitScript(() => {
  const NativeSocket = window.WebSocket;
  window.auditSockets = [];
  window.WebSocket = class extends EventTarget {
    static OPEN = 1; static CLOSED = 3;
    readyState = 0; bufferedAmount = 0; sent = [];
    constructor(url, protocols) {
      super();
      if (!String(url).includes('/ws/sessions/')) return new NativeSocket(url, protocols);
      window.auditSockets.push(this);
      setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
    event(data) { this.onmessage?.({data: JSON.stringify(data)}); }
  };
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const origin = process.env.AUDIT_URL || 'http://127.0.0.1:5175';
if (process.env.AUDIT_WORKSPACE === '1') {
  const requests = {};
  const measure = async (name, action) => {
    const from = requestLog.length;
    await action();
    requests[name] = requestLog.slice(from);
  };
  await page.setViewportSize({width: 1440, height: 900});
  await measure('home', async () => {
    await page.goto(`${origin}/#home`);
    await page.locator('.session-row').first().waitFor();
    await page.waitForTimeout(350);
  });
  await page.screenshot({path:resolve(output, `${phase}-workspace-home.png`)});
  await measure('folder', async () => {
    await page.locator('.page-scroll .folder-navigation select').selectOption('fixture-folder');
    await page.waitForTimeout(500);
  });
  await measure('search', async () => {
    const search = page.locator('.search-field input');
    for (const value of ['人', '人工', '人工智能']) await search.fill(value);
    await page.waitForTimeout(600);
  });
  await measure('open', async () => {
    await page.locator('.session-row').first().click();
    await page.locator('.subtitle-segment').first().waitFor();
  });
  await measure('steady', async () => {
    await page.evaluate(id => window.auditSockets.at(-1).event({type:'session.state', state:'idle', recovered:true,
      session_id:id, event_id:'initial-state', event_seq:0}), lesson.id);
    await page.waitForTimeout(10_600);
  });
  if (phase === 'after') {
    assert.equal(requests.home.filter(item => item.path.endsWith('/settings')).length, 1);
    assert.equal(requests.folder.filter(item => item.path.endsWith('/sessions')).length, 1);
    assert.equal(requests.search.filter(item => item.path.endsWith('/sessions')).length, 1);
    assert.equal(requests.open.filter(item => item.path.endsWith(`/sessions/${lesson.id}`)).length, 1);
    assert.equal(requests.steady.filter(item => item.path.endsWith(`/sessions/${lesson.id}`)).length, 0);
    assert.equal(requests.steady.filter(item => item.path.endsWith(`/sessions/${lesson.id}/status`)).length, 3);
    const workspace = page.locator('.subtitle-workspace');
    const preset = page.locator('.subtitle-preset-options');
    const socketCount = await page.evaluate(() => window.auditSockets.length);
    await preset.locator('summary').click();
    await preset.getByRole('button', { name: '仅译文', exact: true }).click();
    await workspace.locator('[data-subtitle-panel="translation:zh-CN"]').waitFor();
    assert.equal(await workspace.locator('[data-subtitle-panel="source"]').count(), 0);
    await preset.locator('summary').click();
    await preset.getByRole('button', { name: '投影', exact: true }).click();
    await page.waitForFunction(() => Boolean(document.querySelector('.subtitle-workspace')?.dataset.fullscreen));
    await page.screenshot({path:resolve(output, 'after-preset-projection.png')});
    await workspace.getByRole('button', { name: '退出全屏', exact: true }).click();
    await preset.locator('summary').click();
    await preset.getByRole('button', { name: '仅译文', exact: true }).waitFor();
    assert.equal(await preset.getByRole('button', { name: '仅译文', exact: true }).getAttribute('aria-pressed'), 'true');
    await preset.getByRole('button', { name: '恢复布局', exact: true }).click();
    await workspace.locator('[data-subtitle-panel="source"]').waitFor();
    assert.equal(await page.evaluate(() => window.auditSockets.length), socketCount);
  }
  await writeFile(resolve(output, `workspace-requests-${phase}.json`), JSON.stringify(requests, null, 2));
}
const sizes = [[320,568],[360,800],[390,844],[430,932],[844,390],[768,1024],[820,1180],[834,1194],[1024,768],[1180,820],[1194,834],[1280,800],[1366,768],[1440,900],[1920,1080],[2560,1440]];
const names = ['mobile-320-session','mobile-360-session','mobile-390-session-light','mobile-430-session','mobile-landscape-session','ipad-portrait-session','ipad-820-session','ipad-834-session','ipad-landscape-session','tablet-session','ipad-1194-session','laptop-session','laptop-1366-session','desktop-session','desktop-wide-session','desktop-2560-session'];
const metrics = [];
for (let i = 0; i < sizes.length; i++) {
  const [width,height] = sizes[i];
  await page.setViewportSize({width,height});
  await page.goto(`${origin}/#session/${lesson.id}`);
  await page.locator('.subtitle-segment').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  // Let existing ResizeObserver / animation frame follow settle, then inspect history at the same start.
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.locator('.subtitle-list').evaluate(el => { el.style.scrollBehavior='auto'; el.scrollTop=0; el.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(r)));
  const result = await page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const list = document.querySelector('.subtitle-list');
    const bounds = box('.subtitle-list');
    const bar = box('.capture-bar');
    const top = Math.max(0, bounds.top), bottom = Math.min(innerHeight, bounds.bottom, bar.top);
    // Count actual complete text line boxes, not font-size arithmetic or happy-dom geometry.
    let lines = 0;
    for (const text of list.querySelectorAll('.source-text, .translation-text')) {
      const range = document.createRange(); range.selectNodeContents(text);
      const rows = new Set();
      for (const rect of range.getClientRects()) if (rect.height > 0 && rect.top >= top && rect.bottom <= bottom) rows.add(Math.round(rect.top));
      lines += rows.size;
    }
    return { viewport_width:innerWidth, viewport_height:innerHeight, app_height:box('.app-shell').height,
      session_header_height:box('.session-heading').height, subtitle_panel_height:box('.subtitle-panel').height,
      subtitle_list_client_height:list.clientHeight, subtitle_visible_height:Math.max(0, bottom-top),
      capture_bar_height:bar.height, capture_visible:bar.top >= 0 && bar.bottom <= innerHeight+1,
      visible_subtitle_lines:lines, horizontal_overflow:document.documentElement.scrollWidth > innerWidth ||
        [...document.querySelectorAll('.main-content, .session-view, .subtitle-panel')].some(el=>el.scrollWidth>el.clientWidth+1) };
  });
  metrics.push(result);
  if (phase === 'after') {
    assert.equal(result.horizontal_overflow, false, `overflow at ${width}`);
    if (!result.visible_subtitle_lines) {
      await page.screenshot({path:resolve(output, 'caption-height-failure.png')});
      console.error(result, await page.evaluate(() => [...document.querySelectorAll('.subtitle-toolbar, .subtitle-panel-tabs, .subtitle-grid, .subtitle-pane-header, .segment-meta')].slice(0,10).map(el=>[el.className,el.getBoundingClientRect().height])));
    }
    assert.ok(result.visible_subtitle_lines > 0, `at least one complete subtitle line at ${width}x${height}`);
    assert.equal(result.capture_visible, true, `capture visible ${width}x${height}`);
  }
  await page.screenshot({path:resolve(output, `${phase === 'before' ? 'before-' : ''}${names[i]}.png`)});
}
await writeFile(resolve(output, `${phase}.json`), JSON.stringify(metrics, null, 2));

// Compare the same stopped recording, health history, and stages before and after.
const originalLesson = { ...lesson };
const normalHealth = {
  capture_state: 'STOPPED', asr_state: 'CLOSED', archive_state: 'DISABLED', pressure_state: 'NORMAL',
  outstanding_audio_ms: 0, server_queue_max_ms: 8000, queued_audio_ms: 0, input_dbfs: -20,
  received_audio_ms: 90000, sent_audio_ms: 90000, last_audio_age_ms: 0, last_transcript_age_ms: 0,
  transcript_events: 30, finalization_phase: 'DONE'
};
const exampleSource = { sentence_id: 'sentence-18', source_revision: 1, session_id: lesson.id };
const captureHistory = { event_id: 'previous', diagnostic_saved_at: '2026-11-10 09:00', diagnostics: normalHealth };
Object.assign(lesson, {
  mode: 'real', status: 'stopped', capture_diagnostic_event: { diagnostics: normalHealth, event_seq: 5 },
  capture_diagnostic_history: [captureHistory],
  stages: ['一、课堂回顾', '二、人工智能与记忆'].map((topic, i) => ({
    id: 'folding-stage-' + i, topic, summary: '课堂重点以已确认的双语字幕为依据。',
    knowledge_points: [{ text: '工作记忆和学习策略', sources: [exampleSource] }],
    terms: ['작업 기억 · 工作记忆'], decisions: ['使用连续实例'], action_items: ['阅读课堂讲义'],
    source_sentence_ids: [exampleSource.sentence_id], sources: [exampleSource]
  }))
});
await page.reload();
const foldingMetrics = [];
for (const [width, height] of [[320,568],[390,844],[768,1024],[1024,768],[1366,900],[1440,900],[1920,1080]]) {
  await page.setViewportSize({ width, height });
  await page.goto(`${origin}/#session/${lesson.id}`);
  await page.locator('.capture-health').first().waitFor();
  await page.locator('.subtitle-segment').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.subtitle-list').evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const measured = await page.evaluate(() => {
    const body = document.querySelector('.session-view');
    const health = [...document.querySelectorAll('.capture-health')];
    const controls = document.querySelector('.capture-bar').getBoundingClientRect();
    return {
      width: innerWidth, height: innerHeight, diagnosticsHeight: health.reduce((height, box) => height + box.offsetHeight, 0),
      subtitleHeight: document.querySelector('.subtitle-list').clientHeight,
      controlVisible: controls.top >= 0 && controls.bottom <= innerHeight + 1,
      overflow: document.documentElement.scrollWidth > innerWidth || body.scrollWidth > body.clientWidth + 1
    };
  });
  foldingMetrics.push(measured);
  if (phase === 'after') {
    assert.ok(measured.diagnosticsHeight >= 32 && measured.diagnosticsHeight <= 40, JSON.stringify(measured));
    assert.ok(measured.controlVisible && !measured.overflow, JSON.stringify(measured));
    assert.equal(await page.locator('.capture-disclosure').evaluate(el => el.open), false);
    assert.equal(await page.locator('.segment-details[open]').count(), 0);
  }
  await page.screenshot({ path: resolve(output, `folding-${phase}-${width}.png`) });
}
await writeFile(resolve(output, `folding-${phase}.json`), JSON.stringify(foldingMetrics, null, 2));
if (phase === 'after') {
  const cards = page.locator('.stage-card');
  assert.deepEqual(await cards.evaluateAll(items => items.map(item => item.open)), [false, true]);
  assert.equal(await page.locator('.segment-status').count(), 0);
  const caption = page.locator('.segment-details').first();
  await caption.locator('summary').press('Space');
  await caption.getByText(/原文已定稿.*v1/).waitFor();
  await cards.last().locator('.stage-sources > summary').press('Enter');
  await cards.last().locator('.source-chips button').click();
  await page.getByRole('dialog').getByText('原始版本证据仍可追溯').waitFor();
  for (const [language, theme] of [['en','dark'],['ko','light'],['zh-CN','dark']]) {
    Object.assign(preferences, { ui_language: language, theme });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.waitForFunction(({language,theme}) => document.documentElement.lang === language &&
      document.documentElement.classList.contains('dark') === (theme === 'dark'), {language,theme});
    await page.locator('.capture-disclosure > summary').focus();
    await page.keyboard.press('Enter');
    await page.locator('.capture-history > summary').click();
    assert.equal(await page.locator('.capture-history').evaluate(el => el.open), true);
    const control = await page.locator('.capture-start').boundingBox();
    assert.ok(control && control.y >= 0 && control.y + control.height <= 845);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
    await page.screenshot({ path: resolve(output, `folding-${language}-${theme}-expanded.png`) });
  }
  Object.assign(preferences, { ui_language: 'zh-CN', theme: 'light' });
}
Object.assign(lesson, originalLesson, { capture_diagnostic_event: undefined, capture_diagnostic_history: undefined });
if (phase === 'after') {
  await page.reload();
  const checks = [];
  async function checkLayout(label, selector) {
    const result = await page.locator(selector).evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { width:innerWidth, height:innerHeight, overflow:el.scrollWidth>el.clientWidth+1,
        overflowing: [...el.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > rect.right + 1).slice(0, 12).map(child => ({ tag: child.tagName, class: child.className, text: child.textContent.slice(0, 60) })),
        inViewport: rect.left>=-1 && rect.right<=innerWidth+1 && rect.top>=-1 && rect.bottom<=innerHeight+1 };
    });
    assert.equal(result.overflow,false,`${label}: horizontal overflow ${JSON.stringify(result)}`);
    assert.equal(result.inViewport,true,`${label}: outside viewport ${JSON.stringify(result)}`);
    checks.push({label,...result});
  }
  for (const [width,height] of sizes) {
    await page.setViewportSize({width,height});
    for (const name of ['home','settings','library']) {
      await page.goto(`${origin}/#${name}`);
      await page.locator('.page-scroll').waitFor();
      await checkLayout(name,'.page-scroll');
      if(width===390) await page.screenshot({path:resolve(output,`mobile-${name}.png`)});
    }
    await page.goto(`${origin}/#session/${lesson.id}`);
    await page.locator('.subtitle-segment').first().waitFor();
    const tab = page.locator('.mobile-tabs button').filter({hasText:'AI 问答'});
    if(await tab.isVisible()) await tab.click();
    else await page.locator('.insight-tabs button').filter({hasText:'AI 问答'}).click();
    await page.getByLabel('输入问题').fill('한국어 输入法与 English');
    await checkLayout('chat','.chat-panel');
    await checkLayout('chat composer','.chat-compose');
    await checkLayout('chat text','.chat-turns');
    await page.getByLabel('输入问题').dispatchEvent('keydown',{key:'Enter',isComposing:true});
    assert.equal(await page.getByLabel('输入问题').inputValue(),'한국어 输入法与 English');
    await page.locator('.session-details > summary').click();
    await checkLayout('tools','.session-details-content');
    await page.getByRole('button',{name:'本会话资料',exact:true}).click();
    await page.getByRole('dialog').waitFor();
    await checkLayout('documents dialog','.ui-dialog');
    await page.getByRole('dialog').getByRole('button',{name:/查看来源/}).click();
    await page.getByRole('dialog',{name:'资料来源预览',exact:true}).waitFor();
    await page.locator('.document-chunks article').waitFor();
    await checkLayout('document preview','.document-preview');
    await checkLayout('document text','.document-chunks');
    await page.keyboard.press('Escape');
    await page.getByRole('dialog',{name:'资料来源预览',exact:true}).waitFor({state:'hidden'});
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='本会话资料');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.session-details').evaluate(el=>el.open),false);
  }
  // Same SessionView / WebSocket across rotation, pane switches, theme and drawer.
  await page.setViewportSize({width:390,height:844});
  await page.goto(`${origin}/#session/${lesson.id}`);
  await page.getByRole('button',{name:'开始模拟',exact:true}).click();
  await page.getByRole('button',{name:'停止模拟',exact:true}).waitFor();
  const socketCount=await page.evaluate(()=>window.auditSockets.length);
  for(const [width,height] of [[844,390],[1024,768],[1440,900],[390,844]]) {
    await page.setViewportSize({width,height});
    await page.getByRole('button',{name:'停止模拟',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.auditSockets.length),socketCount);
    const tabs=page.locator('.mobile-tabs button');
    if(await tabs.first().isVisible()) { await tabs.nth(2).click(); await tabs.nth(0).click(); }
    if(width===1440) {
      await page.getByRole('button',{name:'折叠侧边栏',exact:true}).click();
      await page.locator('.session-details > summary').click();
      await page.getByRole('button',{name:'切换侧栏',exact:true}).click();
      await page.getByRole('button',{name:'切换侧栏',exact:true}).click();
      await page.locator('.session-details > summary').click();
    }
  }
  await page.getByRole('button',{name:'打开导航',exact:true}).click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await page.getByRole('dialog').getByRole('button',{name:'资料库',exact:true}).isDisabled(),true);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.getByRole('button',{name:'切换深色主题',exact:true}).click();
  await page.waitForFunction(()=>document.documentElement.classList.contains('dark'));
  await page.screenshot({path:resolve(output,'mobile-390-session-dark.png'),animations:'disabled'});
  await page.locator('.session-details > summary').click();
  for(const name of ['删除会话','重置会话内容','本会话资料']) assert.equal(await page.getByRole('button',{name,exact:true}).isDisabled(),true);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>window.auditSockets.length),socketCount);
  assert.equal(await page.evaluate(()=>window.auditSockets.at(-1).sent.filter(x=>JSON.parse(x).type==='start').length),1);
  assert.equal(await page.evaluate(()=>window.auditSockets.at(-1).sent.filter(x=>JSON.parse(x).type==='stop').length),0);
  if(process.env.AUDIT_AUDIO_DIAGNOSTICS==='1'){
    // Exercise the real rendered UI with Mock health/events, never a model or microphone.
    await page.evaluate(id=>{
      const ws=window.auditSockets.at(-1),request=JSON.parse(ws.sent.find(x=>JSON.parse(x).type==='start')).request_id;
      ws.event({type:'session.state',session_id:id,stream_id:'fixture-stream',request_id:request,state:'recording',ready:true,event_seq:1});
      ws.event({type:'capture.health',session_id:id,stream_id:'fixture-stream',diagnostics:{
        received_audio_ms:5000,sent_audio_ms:1500,queued_audio_ms:3500,input_dbfs:-25,
        buffer_state:'DEGRADED',pressure_state:'DEGRADED',outstanding_audio_ms:4500,server_queue_max_ms:8000,
        last_audio_age_ms:20,last_transcript_age_ms:100,archive_state:'DISABLED',
        capture_state:'CAPTURING',asr_state:'DEGRADED',current_send_wait_ms:3000,
        pending_processing_tasks:200,processing_state:'DEGRADED',asr_result_queue_size:3,event_loop_lag_ms:5}});
      for(const [index,kind] of ['audio_delayed','asr_result_uncertain'].entries())ws.event({
        type:'capture.gap',session_id:id,stream_id:'fixture-stream',event_id:`incident-${index}`,event_seq:2+index,
        incident_id:'mock-capture:failure',gap_kind:kind,start_ms:90000,duration_ms:null,message:kind==='audio_delayed'?'Mock 音频延迟':'Mock 识别结果未确认'});
    },lesson.id);
    await page.locator('.capture-disclosure > summary [role=alert]').waitFor();
    assert.equal(await page.locator('.capture-disclosure').evaluate(el => el.open), false);
    await page.locator('.capture-disclosure > summary').click();
    await page.locator('.capture-diagnostics > summary').click();
    const healthText = await page.locator('.capture-health').innerText();
    assert.match(healthText, /当前发送等待\s*3000\s*(?:ms\b|毫秒)/);
    assert.match(healthText, /服务器队列内部等待\s*3500\s*(?:ms\b|毫秒)/);
    assert.match(healthText, /4\.5 \/ 8\.0 s/,'total backlog includes batch/inflight, not just queue');
    const markers = page.locator('.gap-marker');
    await markers.filter({hasText:'识别结果待确认'}).first().waitFor({state:'visible'});
    assert.equal(await markers.count(),1,'同一 incident 的两个事件只显示一个时间轴标记');
    await checkLayout('audio diagnostics','.capture-health');
    await page.screenshot({path:resolve(output,'mobile-audio-diagnostics.png')});
    assert.equal(await page.getByRole('button',{name:'停止模拟',exact:true}).isVisible(),true);
    await page.evaluate(async ({id, health}) => {
      const ws = window.auditSockets.at(-1);
      const request = JSON.parse(ws.sent.find(message => JSON.parse(message).type === 'start'));
      for (let minute = 1; minute <= 105; minute++) {
        const elapsed = minute * 60000;
        ws.event({ type: 'capture.health', session_id: id, stream_id: 'fixture-stream', request_id: request.request_id,
          event_seq: 0, diagnostics: { ...health, capture_state: 'CAPTURING', asr_state: 'STREAMING',
            received_audio_ms: elapsed, sent_audio_ms: elapsed, last_transcript_age_ms: 10, last_audio_age_ms: 10 } });
        if (minute % 15 === 0) await new Promise(requestAnimationFrame);
      }
    }, {id: lesson.id, health: normalHealth});
    assert.equal(await page.locator('.capture-disclosure').evaluate(el => el.open), true);
    assert.equal(await page.locator('.capture-diagnostics').evaluate(el => el.open), true);
    await page.locator('.capture-diagnostics > summary').click();
    await page.locator('.capture-disclosure > summary').click();
  }
  await page.getByRole('button',{name:'停止模拟',exact:true}).click();
  // Short viewport models available layout space only; this is NOT a native Safari keyboard test.
  await page.goto(`${origin}/#session/${lesson.id}`);
  await page.setViewportSize({width:390,height:500});
  await page.locator('.mobile-tabs button').nth(2).click();
  await page.getByLabel('输入问题').fill('한국어 질문 / 输入中');
  await page.getByLabel('输入问题').focus();
  await checkLayout('reduced viewport composer','.chat-compose');
  await page.screenshot({path:resolve(output,'mobile-chat-compact-viewport.png')});
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await page.locator('.subtitle-segment').first().waitFor();
  await page.locator('.subtitle-list').evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});
  await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();
  await page.evaluate(id=>window.auditSockets.at(-1).event({type:'transcript.final',event_id:'audit-final',event_seq:1,
    session_id:id,stream_id:'fixture-stream',sentence_id:'new-final',source_revision:1,text:'LongWord'.repeat(40),start_ms:100000,end_ms:101000,mode:'demo'}),lesson.id);
  await page.locator('#sentence-new-final').waitFor({state:'attached'});
  assert.equal(await page.locator('.subtitle-list').evaluate(el=>el.scrollTop),0,'new final cannot steal history position');
  await page.locator('.subtitle-pane[data-subtitle-panel=source]').getByRole('button',{name:'回到最新',exact:true}).click();
  await page.waitForFunction(()=>{const el=document.querySelector('.subtitle-list');return el.scrollHeight-el.scrollTop-el.clientHeight<2;});
  await checkLayout('long subtitles','.subtitle-list');
  assert.equal(await page.locator('.subtitle-list .subtitle-segment').count(),31,'all historical source rows remain');
  if (process.env.AUDIT_LONG_TRANSCRIPT === '1') {
    await page.setViewportSize({width:1440,height:900});
    const original = lesson.segments, originalStages=lesson.stages;
    const samples = [];
    try {
      for (const count of [500, 1000, 3000, 5000]) {
        lesson.segments = Array.from({length:count}, (_, i) => ({
          ...original[i % original.length], id:`perf-${i}`, sentence_id:`perf-${i}`,
          start_ms:i*1000, end_ms:i*1000+900
        }));
        lesson.stages=count===5000 ? [{id:'viewport-stage',topic:'Viewport reference',summary:'Mock',knowledge_points:[],terms:[],decisions:[],action_items:[],source_sentence_ids:['perf-2500']}] : [];
        await page.reload();
        await page.locator(`#sentence-perf-${count-1}`).waitFor({state:'attached'});
        const sample = await page.evaluate(async ({count, id}) => {
          const list = document.querySelector('.subtitle-list');
          const times = [];
          for (let rev=1; rev<=20; rev++) {
            const text = `오늘은 Transformer architecture를 설명합니다. revision ${rev}.`;
            const start = performance.now();
            window.auditSockets.at(-1).event({
              type:'transcript.partial', session_id:id, stream_id:'fixture-stream',
              event_id:`perf-${count}-partial-${rev}`, event_seq:0,
              sentence_id:'perf-tail', source_revision:rev, text,
              start_ms:count*1000, end_ms:count*1000+rev*50, mode:'demo'
            });
            const tail = () => document.getElementById('sentence-perf-tail');
            // Sample at RAF, not Playwright polling intervals. This is not a React commit timer.
            while (!tail()?.textContent.includes(text)) {
              if (performance.now()-start > 5000) throw Error(`Missing partial revision ${rev}`);
              await new Promise(requestAnimationFrame);
            }
            await new Promise(requestAnimationFrame);
            times.push(performance.now()-start);
          }
          const mixed=[],longTasks=[];
          const observer=PerformanceObserver.supportedEntryTypes.includes('longtask') ? new PerformanceObserver(entries=>{
            for(const entry of entries.getEntries())if(longTasks.length<128)longTasks.push(entry.duration);
          }) : null;
          observer?.observe({entryTypes:['longtask']});
          for(let rev=21;rev<=40;rev++){
            const text=`Korean English 원문 revision ${rev}`,translated='新译文'.repeat(rev%5+1),start=performance.now();
            const base={session_id:id,stream_id:'fixture-stream',sentence_id:'perf-final-'+rev,source_revision:1,event_seq:(rev-21)*2+1,mode:'demo'};
            window.auditSockets.at(-1).event({...base,type:'transcript.final',event_id:`mixed-source-${rev}`,text,start_ms:count*1000+rev*1000,end_ms:count*1000+rev*1000+500});
            window.auditSockets.at(-1).event({...base,type:'translation.final',event_seq:base.event_seq+1,event_id:`mixed-mt-${rev}`,
              translation_revision:1,translation:translated});
            const rendered = () => document.querySelector('.language-subtitle-list [data-timeline-key="segment:fixture-stream:perf-final-' + rev + '"]');
            while(!rendered()?.textContent.includes(translated)){
              if(performance.now()-start>5000)throw Error(`Missing formal translation ${rev} for ${count} rows. Scroll ${list.scrollTop}/${list.scrollHeight-list.clientHeight}, target ${document.getElementById('sentence-perf-final-'+rev)?.textContent}, last ${[...list.querySelectorAll('.subtitle-segment')].at(-1)?.id}`);await new Promise(requestAnimationFrame);
            }
            await new Promise(requestAnimationFrame);mixed.push(performance.now()-start);
          }
          const scroll=[];let last=performance.now();
          for(let frame=0;frame<30;frame++){
            list.scrollTop=Math.max(0,list.scrollTop-90);await new Promise(requestAnimationFrame);
            const now=performance.now();scroll.push(now-last);last=now;
          }
          observer?.disconnect();
          return {rows:count, list_dom_elements:list.querySelectorAll('*').length,
                  partial_event_to_render_frame_ms:times,source_and_translation_to_frame_ms:mixed,
                  scroll_frame_interval_ms:scroll,long_task_durations_ms:observer ? longTasks : null,
                  js_heap_bytes:performance.memory?.usedJSHeapSize ?? null};
        }, {count,id:lesson.id});
        assert.equal(await page.locator('.subtitle-list').getAttribute('data-total-count'),String(count+21));
        for (const list of await page.locator('.subtitle-scroller').all()) {
          assert.ok(await list.locator('.subtitle-segment').count()<100,'each virtual viewport stays bounded');
        }
        samples.push(sample);
        if(count===5000) {
          await page.locator('.subtitle-list').evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});
          await page.locator('#sentence-perf-0').waitFor({state:'attached'});
          await page.locator('#sentence-perf-0 .segment-details > summary').click();
          await page.waitForFunction(() => document.querySelector('#sentence-perf-0 .segment-details').open);
          const historyTop=await page.locator('.subtitle-list').evaluate(el=>el.scrollTop);
          await page.evaluate(id=>window.auditSockets.at(-1).event({type:'transcript.partial',session_id:id,
            stream_id:'fixture-stream',event_id:'history-tail',event_seq:0,sentence_id:'perf-tail',
            source_revision:41,text:'History must not jump',start_ms:5000000,end_ms:5001000,mode:'demo'}),lesson.id);
          await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
          assert.equal(await page.locator('.subtitle-list').evaluate(el=>el.scrollTop),historyTop);
          await page.locator('.stage-sources > summary').click();
          await page.locator('.stage-panel .source-chips button').click();
          await page.locator('#sentence-perf-2500.highlight-source').waitFor({state:'visible'});
          await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
          const visibleAnchor = () => page.locator('.subtitle-list').evaluate(el=>{
            const top=el.getBoundingClientRect().top;
            const node=[...el.querySelectorAll('.subtitle-segment')].find(n=>n.getBoundingClientRect().bottom>top);
            return {id:node.id,y:node.getBoundingClientRect().top-top};
          });
          const anchor = await visibleAnchor();
          await page.getByRole('button',{name:'隐藏原文',exact:true}).click();
          await page.locator('.subtitle-list').waitFor({state:'detached'});
          await page.getByRole('button',{name:'显示原文',exact:true}).first().click();
          try { await page.waitForFunction(anchor=>{
            const node=document.getElementById(anchor.id),list=document.querySelector('.subtitle-list');
            return node && Math.abs(node.getBoundingClientRect().top-list.getBoundingClientRect().top-anchor.y)<2;
          },anchor,{timeout:5000}); } catch(error) {
            console.log('anchor failure',anchor,await page.locator('.subtitle-list').evaluate(el=>({top:el.scrollTop,
              rows:[...el.querySelectorAll('.subtitle-segment')].map(n=>({id:n.id,y:n.getBoundingClientRect().top-el.getBoundingClientRect().top}))})));
            await page.screenshot({path:resolve(output,'anchor-failure.png')});throw error;
          }
          await page.evaluate(id=>window.auditSockets.at(-1).event({type:'capture.gap',session_id:id,
            stream_id:'fixture-stream',event_id:'viewport-gap',event_seq:41,incident_id:'viewport-gap',
            start_ms:0,gap_kind:'asr_result_uncertain'}),lesson.id);
          try { await page.waitForFunction(anchor=>{
            const node=document.getElementById(anchor.id),list=document.querySelector('.subtitle-list');
            return node && Math.abs(node.getBoundingClientRect().top-list.getBoundingClientRect().top-anchor.y)<2;
          },anchor, { timeout: 5000 }); } catch (error) {
            console.error('gap anchor failure', anchor, await visibleAnchor(), await page.locator('.subtitle-list').evaluate(el=>({
              scrollTop:el.scrollTop,total:el.dataset.totalCount,
            })));
            await page.screenshot({path:resolve(output,'gap-anchor-failure.png')});
            throw error;
          }
          // Hiding the source can move a partly visible row fully above the viewport.
          // Font scaling must preserve the anchor that is actually visible at this point.
          const fontAnchor = await visibleAnchor();
          await page.locator('.source-text').evaluateAll(nodes=>nodes.forEach(node=>node.style.fontSize='36px'));
          try { await page.waitForFunction(anchor=>{
            const node=document.getElementById(anchor.id),list=document.querySelector('.subtitle-list');
            return node && Math.abs(node.getBoundingClientRect().top-list.getBoundingClientRect().top-anchor.y)<2;
          },fontAnchor,{timeout:5000}); } catch (error) {
            console.error('font-size anchor', fontAnchor, await page.locator('.subtitle-list').evaluate((list, id) => {
              const rect = list.getBoundingClientRect(), row = document.getElementById(id)?.getBoundingClientRect();
              return { scrollTop: list.scrollTop, viewportTop: rect.top, anchor: row && { y: row.top - rect.top, height: row.height } };
            }, fontAnchor.id));
            throw error;
          }
          await page.locator('.source-text').evaluateAll(nodes=>nodes.forEach(node=>node.style.fontSize='24px'));
          await page.locator('.subtitle-list').evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});
          await page.locator('#sentence-perf-0 .segment-details[open]').waitFor({state:'attached'});
          await page.locator('.subtitle-pane[data-subtitle-panel=source]').getByRole('button',{name:'回到最新',exact:true}).click();
          await page.waitForFunction(()=>{const el=document.querySelector('.subtitle-list');return el.scrollHeight-el.scrollTop-el.clientHeight<2;});
          await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedTranscript=text;}}}));
          await page.locator('.subtitle-copy-options > summary').click();
          await page.getByRole('button',{name:'复制全部字幕',exact:true}).click();
          const copied=await page.evaluate(()=>window.copiedTranscript);
          assert.equal(copied.split('\n\n').length,5022,'clipboard includes 5021 subtitle rows and the audio gap');
          assert.ok(copied.includes('viewport-gap') || copied.includes('00:00'));
          assert.ok(copied.includes('History must not jump'));
          await page.screenshot({path:resolve(output,'virtual-transcript-5000.png')});
        }
      }
      await writeFile(resolve(output,'long-transcript.json'),JSON.stringify(samples,null,2));
    } finally {
      lesson.segments = original;lesson.stages=originalStages;
    }
  }
  // Restore a selected RTL target from a mock history snapshot without touching preference logic.
  const oldTarget=lesson.target_language;
  lesson.target_language='ar';
  const originals=lesson.segments;
  lesson.segments=originals.map(s=>({...s,target_language:'ar',translation:'هذه ترجمة تجريبية للنص الأصلي في المحاضرة.'}));
  await page.reload();
  await page.locator('.translation-text[dir="rtl"]').first().waitFor();
  await checkLayout('RTL subtitles','.subtitle-list');
  lesson.target_language=oldTarget; lesson.segments=originals;
  await page.setViewportSize({width:844,height:390});
  await page.evaluate(id=>window.auditSockets.at(-1).event({type:'processing.failed',event_id:'mock-error',event_seq:101,session_id:id,task_kind:'translate',message:'模拟错误：翻译服务暂时不可用，请检查连接。原文仍保留。'}),lesson.id);
  await page.getByRole('alert').waitFor();
  await checkLayout('landscape visible error','.session-notice');
  await checkLayout('landscape capture with error','.capture-bar');
  await page.setViewportSize({width:390,height:844});
  await page.goto(`${origin}/#home`);
  await page.getByRole('button',{name:'打开导航',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'新建会话',exact:true}).click();
  await page.getByRole('dialog',{name:'新建会话',exact:true}).waitFor();
  await checkLayout('create dialog','.ui-dialog');
  await page.screenshot({path:resolve(output,'mobile-create-dialog.png')});
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='打开导航');
  if (process.env.AUDIT_I18N === '1') {
    for (const language of ['zh-CN', 'en', 'ko']) {
      preferences.ui_language = language;
      for (const theme of ['light', 'dark']) {
        preferences.theme = theme;
        for (const [width, height] of [[320,568],[375,667],[390,844],[768,1024],[1024,768],[1280,800],[1440,900],[1920,1080]]) {
          await page.setViewportSize({width,height});
          for (const route of ['home','settings','library',`session/${lesson.id}`]) {
            await page.goto(`${origin}/#${route}`);
            await page.reload();
            await page.waitForFunction(lang => document.documentElement.lang === lang, language);
            const selector = route.startsWith('session/') ? '.subtitle-panel' : '.page-scroll';
            await page.locator(selector).waitFor();
            await checkLayout(`${language}/${theme}/${route}`, selector);
            assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth), false);
            if (width === 1440) await page.screenshot({path:resolve(output,`${language}-${theme}-${route.split('/')[0]}.png`)});
          }
        }
      }
    }
  }
  if (process.env.AUDIT_MULTILINGUAL === '1') {
    const registry = JSON.parse(await readFile(new URL('../../../backend/app/data/translation_languages.json', import.meta.url), 'utf8'));
    const targets = Object.keys(registry);
    const originals = lesson.segments;
    const matrix = [];
    const sample = {
      'zh-CN': '一条完整的正式译文。',
      en: 'English ' + 'UninterruptedTechnicalVocabulary'.repeat(15),
      ko: '한국어 자막 예시입니다.',
      ja: '日本語の字幕を表示します。',
      ar: 'هذه ترجمة للنص الأصلي باللغة العربية.',
    };
    preferences.ui_language = 'zh-CN';
    preferences.theme = 'light';
    preferences.multilingual_subtitles_enabled = true;
    lesson.target_language = null;
    lesson.target_languages = targets;
    lesson.segments = originals.map(s => ({
      ...s, target_language: null, translation: '', translation_revision: 0,
      translations: Object.fromEntries(targets.map(code => [code, {
        target_language: code, source_revision: s.source_revision, translation_revision: 1,
        status: code === 'ko' ? 'failed' : 'final', text: code === 'ko' ? '' : sample[code] || registry[code].label,
      }])),
    }));
    const combinations = [
      ['source'], ['en'], ['zh-CN','en'], ['source','zh-CN'], ['source','zh-CN','en'],
      ['source','zh-CN','ja','ar'], ['source','zh-CN','en','ja','ar'], ['ja','ar','en'], ['source', ...targets],
    ];
    const key = 'classbridge.subtitles.v1:' + lesson.id;
    for (const [width, height] of [[2560,1440],[1920,1080],[1440,900],[1366,768],[1280,720],[1024,768],[768,1024],[390,844],[320,568]]) {
      await page.setViewportSize({width,height});
      for (const shown of combinations) {
        await page.evaluate(({key,shown,targets}) => localStorage.setItem(key, JSON.stringify({
          source:shown.includes('source'), hidden:targets.filter(code => !shown.includes(code)), layout:'auto',
          active:shown[0] === 'source' ? 'source' : 'translation:'+shown[0],
        })), {key,shown,targets});
        await page.goto(origin + '/#session/' + lesson.id);
        await page.reload();
        await page.locator('.subtitle-pane').first().waitFor({state:'attached'});
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const captured = await page.evaluate(() => {
          const grid = document.querySelector('.subtitle-grid');
          const bounds = grid.getBoundingClientRect();
          const panes = [...grid.querySelectorAll('.subtitle-pane')];
          const boxes = panes.map(pane => pane.getBoundingClientRect());
          const fits = boxes.every(rect => rect.width > 0 && rect.height > 0 &&
            rect.left >= bounds.left-1 && rect.right <= bounds.right+1 && rect.bottom <= bounds.bottom+1);
          const overlaps = boxes.some((a, index) => boxes.slice(index+1).some(b =>
            Math.min(a.right,b.right)-Math.max(a.left,b.left)>1 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1));
          const capture = document.querySelector('.capture-bar').getBoundingClientRect();
          return {layout:grid.dataset.subtitleLayout, mounted:panes.map(pane => pane.dataset.subtitlePanel),
            fits, overlaps, barVisible:capture.top >= 0 && capture.bottom <= innerHeight+1,
            horizontalOverflow:document.documentElement.scrollWidth>innerWidth || panes.some(pane =>
              pane.querySelector('.subtitle-scroller').scrollWidth > pane.querySelector('.subtitle-scroller').clientWidth+1)};
        });
        assert.ok(captured.fits && captured.barVisible && !captured.overlaps && !captured.horizontalOverflow,
          JSON.stringify({width,height,shown,...captured}));
        const ids = shown.map(code => code === 'source' ? code : 'translation:'+code);
        assert.deepEqual(captured.mounted, captured.layout === 'tabs' ? ids.slice(0,1) : ['source', ...targets.map(code=>'translation:'+code)].filter(id=>ids.includes(id)));
        matrix.push({width,height,shown,...captured});
        if (shown.length === 3 && shown[0] === 'source' || shown.length === 4) {
          await page.screenshot({path:resolve(output,'p7-'+width+'x'+height+'-'+shown.length+'.png')});
        }
      }
    }
    await page.setViewportSize({width:1440,height:900});
    await page.locator('.subtitle-pane').first().waitFor();
    await page.evaluate(({key,targets}) => localStorage.setItem(key, JSON.stringify({
      source: true, hidden: targets.filter(code=>code !== 'en'), layout: 'horizontal', active: 'source',
    })), {key,targets});
    await page.reload();
    const original = page.locator('.subtitle-list');
    const english = page.locator('[data-subtitle-panel="translation:en"] .subtitle-scroller');
    await english.waitFor();
    const captureBar = page.locator('.capture-bar');
    await captureBar.locator('.capture-start').click();
    await page.evaluate(id=>{
      const socket=window.auditSockets.at(-1);
      const request=socket.sent.map(frame=>JSON.parse(frame)).find(frame=>frame.type==='start');
      socket.event({type:'session.state', state:'recording', ready:true, mode:'demo', event_seq:1,
        event_id:'p7-live-ready', session_id:id, stream_id:'p7-live', request_id:request.request_id});
    },lesson.id);
    await captureBar.locator('.stop-button').waitFor();
    const latest = await english.evaluate(list=>list.scrollTop);
    await original.evaluate(list=>{list.scrollTop=0;list.dispatchEvent(new Event('scroll'));});
    assert.ok(latest > 0 && await english.evaluate(list=>list.scrollTop) >= latest-2,
      'independent source scroll leaves English at live position');
    const visibility = page.locator('.subtitle-toolbar .subtitle-view-options').last();
    await visibility.locator('summary').click();
    await visibility.getByRole('checkbox',{name:'同步时间轴'}).check();
    await visibility.locator('summary').click();
    await original.evaluate(list=>{
      const row=list.querySelector('#sentence-sentence-8');
      list.scrollTop=row.getBoundingClientRect().top-list.getBoundingClientRect().top+list.scrollTop+2;
      list.dispatchEvent(new Event('scroll'));
    });
    await page.waitForFunction(()=>{
      const list=document.querySelector('[data-subtitle-panel="translation:en"] .subtitle-scroller');
      const first=[...list.querySelectorAll('.subtitle-segment')].find(row=>row.getBoundingClientRect().bottom>list.getBoundingClientRect().top+1);
      return first?.dataset.timelineKey==='segment:fixture-stream:sentence-8';
    });
    const widthBefore = await original.evaluate(list=>list.clientWidth);
    await page.getByRole('separator',{name:'调整字幕窗口比例'}).press('ArrowRight');
    assert.ok(await original.evaluate(list=>list.clientWidth) > widthBefore,'keyboard separator resizes adjacent panes');
    const toolbar = page.locator('.subtitle-toolbar');
    const currentConnections = await page.evaluate(() => window.auditSockets.length);
    const sourceToggle = toolbar.getByRole('button',{name:'隐藏原文',exact:true});
    await sourceToggle.click();
    await page.locator('.subtitle-pane[data-subtitle-panel=source]').waitFor({state:'detached'});
    await toolbar.getByRole('button',{name:'全屏',exact:true}).click();
    await page.locator('.subtitle-workspace[data-fullscreen=native]').waitFor();
    assert.equal(await page.evaluate(() => document.fullscreenElement?.classList.contains('subtitle-workspace')),true);
    await page.evaluate(() => document.exitFullscreen());
    await page.locator('.subtitle-workspace:not([data-fullscreen])').waitFor();
    await page.evaluate(() => Object.defineProperty(Element.prototype,'requestFullscreen',{configurable:true,
      value:() => Promise.reject(new Error('forced test rejection'))}));
    await toolbar.getByRole('button',{name:'全屏',exact:true}).click();
    await page.locator('.subtitle-workspace[data-fullscreen=css]').waitFor();
    await toolbar.getByRole('button',{name:'显示原文',exact:true}).click();
    await page.screenshot({path:resolve(output,'p7-fullscreen-fallback.png')});
    await page.keyboard.press('Escape');
    await page.locator('.subtitle-workspace:not([data-fullscreen])').waitFor();
    assert.equal(await page.locator('.subtitle-pane[data-subtitle-panel=source]').count(),0);
    assert.equal(await page.evaluate(() => window.auditSockets.length),currentConnections);
    await toolbar.getByRole('button',{name:'显示原文',exact:true}).click();
    await page.locator('.subtitle-pane[data-subtitle-panel=source]').waitFor();
    await page.locator('[data-subtitle-panel="source"] .subtitle-pane-header button[aria-label]').last().click();
    await page.locator('.subtitle-workspace[data-fullscreen=css]').waitFor();
    assert.deepEqual(await page.locator('.subtitle-pane').evaluateAll(nodes=>nodes.map(node=>node.dataset.subtitlePanel)),['source']);
    await toolbar.getByRole('button',{name:'退出全屏',exact:true}).click();
    await page.locator('.subtitle-workspace:not([data-fullscreen])').waitFor();
    assert.equal(await captureBar.locator('.stop-button').count(),1);
    const controlsSent = await page.evaluate(()=>window.auditSockets.at(-1).sent.map(frame=>JSON.parse(frame).type));
    assert.deepEqual(controlsSent.filter(type=>type==='start'||type==='stop'),['start']);
    await captureBar.locator('.stop-button').click();
    await writeFile(resolve(output,'p7-multilingual-layout.json'), JSON.stringify({matrix, native:true, fallback:true,
      independentScroll:true, synchronizedScroll:true, keyboardResize:true, capturePreserved:true,
      oldConnections:currentConnections, newConnections:await page.evaluate(() => window.auditSockets.length)},null,2));
    lesson.target_languages = [];
    lesson.segments = originals;
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({source:false})),key);
    await page.reload();
    await page.locator('.subtitle-no-panels').waitFor();
    await page.locator('.subtitle-no-panels button').first().click();
    assert.deepEqual(await page.locator('.subtitle-pane').evaluateAll(nodes=>nodes.map(node=>node.dataset.subtitlePanel)),['source']);
  }
  await context.route('**/api/auth/me', route=>route.fulfill({status:401,contentType:'application/json',body:'{"detail":"Mock login required"}'}));
  for(const [width,height] of sizes) {
    await page.setViewportSize({width,height});
    await page.reload();
    await page.locator('.login-box').waitFor();
    assert.equal(await page.locator('.login').evaluate(el=>el.scrollWidth>el.clientWidth+1),false,`login overflow ${width}`);
    await page.locator('.login-box input[type="password"]').scrollIntoViewIfNeeded();
    const rect=await page.locator('.login-box input[type="password"]').boundingBox();
    assert.ok(rect && rect.y>=0 && rect.y+rect.height<=height,'login input remains reachable');
    checks.push({label:'login',width,height,overflow:false});
  }
  await writeFile(resolve(output,'checks.json'),JSON.stringify({checks,lifecycle:'same mock WebSocket; one start, no stop across resize/tabs/theme/drawer/sidebar',native_keyboard_tested:false},null,2));
}
assert.deepEqual(errors, [], 'no browser runtime errors');
console.log(JSON.stringify(metrics));
await browser.close();
