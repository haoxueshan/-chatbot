// Chromium checks with isolated HTTP and WebSocket fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const origin = process.env.AUDIT_URL || 'http://127.0.0.1:5177';
const output = resolve(process.env.AUDIT_OUTPUT || '../docs/screenshots/chat-workspace');
const phase = process.argv[2] || 'after';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const preferences = { theme:'light', subtitle_size:24, show_original:true, terms:[], target_language:'zh-CN', ui_language:'zh-CN' };
const session = { id:'mock-chat', title:'讨论记录 · ClassBridge 问答验证', kind:'meeting', mode:'demo', status:'stopped',
  captured_ms:60000, duration_ms:60000, created_at:'2026-12-02T00:00:00Z', target_language:'zh-CN', retain_audio:false, stages:[],
  segments:[{sentence_id:'source-one', stream_id:'stream', source_revision:2, translation_revision:1, source_final:true, translation_final:true,
    start_ms:0, end_ms:2000, status:'final', mode:'demo', text:'근거에 따라 결정을 내립니다.', translation:'根据证据作出决策。'}] };
const citation = {id:'cite-1', kind:'sentence', session_id:session.id, sentence_id:'source-one', source_revision:2,
  label:'E1', quote:'근거에 따라 결정을 내립니다. 根据证据作出决策。'};
const history = Array.from({length:8}, (_, i) => ({id:'turn-'+i, question:'本次讨论的主要结论是什么？ '+(i+1),
  answer:'**结论**\n\n- 先核对记录，再作出决策。\n- 需要保留可核对的证据 [E1]。\n\n落实本次讨论的结论前，建议复核相关资料。',
  citations:[citation], mode:'demo', scope:'session'}));
const documents = [{id:'doc',name:'项目资料.pdf',status:'ready'}, {id:'processing',name:'等待处理.pdf',status:'parsing'}];
const posts = [];
let holdReply = false, releaseReply;
let connections = 0;
await context.route('**/*', async route => {
  const request = route.request(), url = new URL(request.url());
  if (url.origin !== origin) return route.abort();
  if (!url.pathname.startsWith('/api/')) return route.continue();
  if (url.pathname === '/api/chat' && request.method() === 'POST') {
    posts.push(request.postDataJSON());
    if (holdReply) await new Promise(resolve => { releaseReply = resolve; });
    return route.fulfill({json:{id:'posted-'+posts.length, answer:'**已保存的回答** [E1]', citations:[citation], mode:'demo'}});
  }
  if (url.pathname === '/api/settings' && request.method() === 'PATCH') Object.assign(preferences,request.postDataJSON());
  const data = url.pathname === '/api/auth/me' ? {id:'mock',username:'问答验收'} :
    url.pathname === '/api/settings' ? preferences : url.pathname === '/api/sessions' ? [session] :
    url.pathname === '/api/sessions/'+session.id ? session : url.pathname === '/api/chat' ? history :
    url.pathname === '/api/documents' ? documents : [];
  return route.fulfill({json:data});
});
await context.routeWebSocket('**/ws/sessions/**', socket => {
  connections++;
  socket.onMessage(message => {
    const body = JSON.parse(message);
    if (body.type === 'start') socket.send(JSON.stringify({type:'session.state', state:'recording', ready:true,
      session_id:session.id, stream_id:'stream', event_seq:1, request_id:body.request_id}));
  });
});
const page = await context.newPage();
page.setDefaultTimeout(8000);
const metrics = [];
async function openChat() {
  const mobile = page.locator('.mobile-tabs button').last();
  if (await mobile.isVisible()) await mobile.click();
  else await page.locator('.insight-tabs button').last().click();
  await page.locator('.answer-text').last().waitFor();
  if (phase === 'after') await page.locator('.answer-text strong').last().waitFor();
}
try {
  for (const [width,height] of [[320,568],[390,844],[768,1024],[1024,768],[1366,900],[1440,900],[1920,1080]]) {
    await page.setViewportSize({width,height});
    await page.goto(origin+'/#session/'+session.id);
    await page.locator('.session-body').waitFor();
    await openChat();
    await page.evaluate(() => document.fonts.ready);
    const measure = await page.locator('.chat-panel').evaluate(panel => {
      const box = panel.getBoundingClientRect(), bar = document.querySelector('.capture-bar').getBoundingClientRect();
      return {width:innerWidth, height:innerHeight, panelWidth:Math.round(box.width),
        fillsPane: Math.abs(box.width - panel.closest('.insight-sidebar').clientWidth) < 2,
        overflow:document.documentElement.scrollWidth > innerWidth || panel.scrollWidth > panel.clientWidth + 1,
        controlsVisible:bar.top >= 0 && bar.bottom <= innerHeight + 1};
    });
    metrics.push(measure);
    if (phase === 'after') assert.ok(!measure.overflow && measure.controlsVisible && measure.fillsPane, JSON.stringify(measure));
    await page.screenshot({path:resolve(output, phase+'-'+width+'.png')});
  }
  await writeFile(resolve(output, phase+'.json'),JSON.stringify(metrics,null,2));
  if (phase === 'after') {
    await page.setViewportSize({width:1440,height:900});
    await page.reload();
    await openChat();
    await page.getByRole('button',{name:'开始模拟',exact:true}).click();
    await page.getByRole('button',{name:'停止模拟',exact:true}).waitFor();
    const currentConnections = connections;
    const scope = page.getByLabel('问答检索范围');
    const layout = page.getByLabel('问答布局');
    const input = page.getByLabel('输入问题');
    const list = page.locator('.chat-turns');
    await page.evaluate(() => { window.chatBeforeLayout = document.querySelector('.chat-panel'); });
    await scope.selectOption('documents');
    await page.getByRole('checkbox',{name:'项目资料.pdf'}).check();
    assert.equal(await page.getByRole('checkbox',{name:/等待处理/}).isDisabled(),true);
    await page.locator('.chat-documents > summary').click();
    await input.fill('这是一条未发送的问题草稿。');
    const width = () => page.locator('.chat-panel').evaluate(panel => panel.clientWidth);
    const startingWidth = await width();
    await layout.selectOption('balanced');
    assert.ok(await width() > startingWidth);
    await page.screenshot({path:resolve(output,'after-1440-balanced.png')});
    const seekHistory = () => list.evaluate(el => { el.scrollTop = el.querySelector('.chat-turn').offsetHeight + 14; });
    const anchor = () => list.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const row = Array.from(el.querySelectorAll('[data-chat-turn]')).find(node => node.getBoundingClientRect().bottom > top);
      return [row.dataset.chatTurn,row.getBoundingClientRect().top-top];
    });
    await seekHistory();
    await page.getByRole('button',{name:'返回最新回答'}).waitFor();
    const before = await anchor();
    await page.getByRole('button',{name:'最大化问答'}).click();
    assert.equal(await page.locator('.subtitle-panel').isVisible(),false);
    await page.waitForFunction(([key,offset]) => {
      const el=document.querySelector('.chat-turns'),row=el.querySelector('[data-chat-turn="'+key+'"]');
      return Math.abs(row.getBoundingClientRect().top-el.getBoundingClientRect().top-offset) < 2;
    },before);
    assert.equal(await input.inputValue(),'这是一条未发送的问题草稿。');
    assert.equal(await scope.inputValue(),'documents');
    assert.equal(await page.locator('.chat-documents').evaluate(el=>el.open),false);
    await page.screenshot({path:resolve(output,'after-1440-focus.png')});
    await page.getByRole('button',{name:'还原问答布局'}).click();
    assert.equal(await layout.inputValue(),'balanced');
    assert.equal(await page.evaluate(()=>window.chatBeforeLayout===document.querySelector('.chat-panel')),true);
    assert.equal(connections,currentConnections);
    assert.equal(await page.getByRole('button',{name:'停止模拟',exact:true}).isVisible(),true);
    await page.setViewportSize({width:768,height:1024});
    assert.ok(await input.isVisible());
    assert.equal(await input.inputValue(),'这是一条未发送的问题草稿。');
    await page.setViewportSize({width:1440,height:900});
    await page.waitForFunction(([key,offset]) => {
      const el=document.querySelector('.chat-turns'),row=el.querySelector('[data-chat-turn="'+key+'"]');
      return Math.abs(row.getBoundingClientRect().top-el.getBoundingClientRect().top-offset) < 2;
    },before);

    const readingTurn = list.locator('[data-chat-turn="'+before[0]+'"]');
    const references = readingTurn.locator('.chat-references');
    assert.equal(await references.evaluate(el=>el.open),false);
    await references.locator('summary').press('Enter');
    await references.locator('.citation-card').waitFor();
    assert.deepEqual(await anchor(),before);
    await references.locator('.citation-card').click();
    await page.locator('#sentence-source-one.highlight-source').waitFor();
    await page.getByRole('dialog').getByText('근거에 따라 결정을 내립니다. 根据证据作出决策。').waitFor();
    await page.getByRole('button',{name:'关闭引用'}).click();

    holdReply = true;
    await input.press('Enter');
    await page.locator('.chat-working').waitFor();
    await page.waitForFunction(() => {
      const el=document.querySelector('.chat-turns');
      return el.scrollHeight-el.clientHeight-el.scrollTop<2;
    });
    await seekHistory();
    await page.getByRole('button',{name:'返回最新回答'}).waitFor();
    const whileWaiting = await anchor();
    releaseReply();
    await list.getByText('已保存的回答').waitFor({state:'attached'});
    assert.deepEqual(await anchor(),whileWaiting);
    assert.equal(await references.evaluate(el=>el.open),true);
    assert.equal(posts.length,1);
    assert.deepEqual(posts[0].document_ids,['doc']);
    await page.getByRole('button',{name:'返回最新回答'}).click();
    assert.equal(await page.getByRole('button',{name:'返回最新回答'}).isVisible(),false);
    await page.evaluate(() => Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText:async text=>{window.copiedAnswer=text;}
    }}));
    const recent = list.locator('.chat-turn').last();
    await recent.locator('.chat-actions > summary').click();
    await recent.getByRole('button',{name:'复制回答'}).click();
    assert.equal(await page.evaluate(()=>window.copiedAnswer),'**已保存的回答** [E1]');
  }
} finally {
  await browser.close();
}
