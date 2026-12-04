// Isolated browser test. All API calls and sockets use synthetic data.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const engine = process.env.AUDIT_BROWSER || 'chromium';
assert.ok(['chromium', 'webkit'].includes(engine));
const origin = process.env.AUDIT_URL || 'http://127.0.0.1:5175';
const baseline = process.env.AUDIT_BASELINE === '1';
const accountOnly = process.env.AUDIT_ACCOUNT_ONLY === '1';
const menuOnly = process.env.AUDIT_MENU_ONLY === '1';
const browser = await playwright[engine].launch();
const configurations = [
  [1920, 1080, 40], [1440, 900, 80], [1366, 768, 120], [1194, 834, 500],
  [1180, 820, 40], [1024, 768, 40], [834, 1194, 80], [820, 1180, 40],
  [390, 844, 40], [320, 568, 40], [390, 844, 40, true],
];

try {
  const cases = menuOnly ? [[834, 1194, 40]] : baseline ? configurations.slice(0, 4) : configurations;
  for (const [width, height, loaded, detail] of accountOnly ? [] : cases) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width <= 1194 });
    await context.addInitScript(() => {
      window.workspaceCommits = 0;
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        renderers: new Map(),
        inject(renderer) {
          const id = this.renderers.size + 1;
          this.renderers.set(id, renderer);
          return id;
        },
        onScheduleFiberRoot() {},
        onCommitFiberUnmount() {},
        onCommitFiberRoot() { window.workspaceCommits++; },
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.routeWebSocket('**/ws/**', () => {});
    const rows = Array.from({length: loaded === 500 ? 500 : loaded + 10}, (_, index) => ({
      id: `row-${index}`, title: `Mock session ${index}`, mode: 'demo', kind: 'classroom',
      status: 'idle', folder_id: 'folder', target_language: 'zh-CN', duration_ms: 0, captured_ms: 0,
      created_at: '2026-11-30T16:30:00+00:00',
    }));
    const target = rows[loaded === 80 ? 24 : Math.floor(loaded / 2)];
    const log = [];
    let removed = false;
    let pinned = true;
    let refused = false;
    const failedResource = loaded === 80 ? 'folders' : width === 820 ? 'list' : width === 320 ? 'nav' : '';
    let failedOnce = false;
    let delayed;
    let releaseStale;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      const path = url.pathname.slice(4);
      const view = url.searchParams.get('view');
      const current = rows.filter(row => !removed || row.id !== target.id);
      let status = 200;
      let value = [];
      if (path === '/auth/me') value = { id: 'mock-account', username: 'Mock' };
      if (path === '/settings') value = { theme: 'light', ui_language: 'zh-CN' };
      if (path === '/session-folders') {
        value = [{ id: 'folder', name: 'Mock folder', session_count: current.length }];
      }
      if (path === '/sessions' && view === 'navigation') {
        value = { recent: removed ? current.slice(0, 8) : [target, ...current.slice(0, 7)], pinned: !removed && pinned ? [target] : [] };
      }
      if (path === '/sessions' && view === 'workspace') {
        const offset = Number(url.searchParams.get('offset'));
        const limit = Number(url.searchParams.get('limit') || 40);
        value = { items: current.slice(offset, offset + limit), total: current.length, real: 0, captured_ms: 0,
          next_offset: offset + limit < current.length ? offset + limit : null };
        if (!removed && delayed) {
          const waiting = delayed;
          delayed = undefined;
          await new Promise(resolve => {
            releaseStale = resolve;
            waiting();
          });
        }
      }
      if (path === `/sessions/${target.id}`) {
        if (method === 'DELETE') {
          if (width === 320 && !refused) {
            refused = true;
            log.push({ method, path, status: 409, bytes: 0 });
            return route.fulfill({ status: 409, json: { detail: { code: 'session_active', message: '模拟：会话正在录音' } } });
          }
          removed = true;
          if (width === 1024) {
            log.push({ method, path, status: 'lost response', bytes: 0 });
            // Leave the transport pending. The client deadline must perform the GET check.
            return;
          }
          value = {ok: true};
        }
        else if (method === 'PATCH') {
          pinned = route.request().postDataJSON().pinned;
          value = { id: target.id, title: target.title, pinned };
        }
        else if (!removed) value = { ...target, segments: [], stages: [], event_seq: 0 };
        else { status = 404; value = { detail: { code: 'not_found', message: '会话不存在' } }; }
      }
      if (path === `/sessions/${target.id}/folder` && method === 'PATCH') {
        target.folder_id = route.request().postDataJSON().folder_id;
        value = { ok: true };
      }
      if (path === `/sessions/${target.id}/exists`) {
        status = removed ? 404 : 200;
        value = removed ? { detail: { code: 'not_found', message: '会话不存在' } } : { id: target.id };
      }
      const resource = path === '/session-folders' ? 'folders'
        : view === 'workspace' ? 'list' : view === 'navigation' ? 'nav' : '';
      if (!baseline && removed && resource && resource === failedResource && !failedOnce) {
        failedOnce = true;
        status = 503;
        value = { detail: 'Mock sync error' };
      }
      const body = JSON.stringify(value);
      log.push({ method, path, view, status, bytes: Buffer.byteLength(body), query: url.search });
      await route.fulfill({ status, contentType: 'application/json', body }).catch(error => {
        if (!removed || body.includes('"total":') === false) throw error;
      });
    });
    await page.goto(`${origin}/#home`);
    const list = page.locator('.session-entry');
    const sort = page.locator('select').filter({ has: page.locator('option[value="oldest"]') });
    const countIs = count => page.waitForFunction(n => document.querySelectorAll('.session-entry').length === n, count);
    try { await countIs(40); }
    catch (error) {
      console.error({ url: page.url(), errors, log, text: (await page.locator('body').innerText()).slice(0, 500) });
      throw error;
    }
    if (width === 1366) {
      await page.locator('.home .folder-navigation select').selectOption('folder');
      await page.getByLabel('搜索会话与字幕').fill('Mock session');
      await sort.selectOption('oldest');
      await page.getByRole('button', {name: '加载更多'}).waitFor();
    }
    if (loaded === 80) {
      await page.locator(`.session-row[title="${target.title}"]`).click();
      await page.waitForURL(`**/#session/${target.id}`);
      await page.evaluate(() => { location.hash = 'home'; });
      await countIs(40);
    }
    for (let count = 40; count < loaded; count += 40) {
      await page.getByRole('button', {name: '加载更多'}).click();
      await countIs(Math.min(count + 40, loaded));
    }
    if (width === 1180 && !baseline) {
      const started = new Promise(resolve => { delayed = resolve; });
      await page.getByRole('button', {name: '刷新', exact: true}).click();
      await started;
    }
    const row = list.filter({ has: page.locator(`.session-row[title="${target.title}"]`) });
    const action = row.locator('summary');
    const activate = locator => width <= 1194 ? locator.tap() : locator.click();
    const open = () => activate(action);
    const openDeletion = async () => {
      await open();
      await activate(row.getByRole('button', {name: '删除会话'}));
    };
    const dialog = page.getByRole('dialog', {name: '删除会话'});
    if (menuOnly) {
      await open();
      await action.focus();
      const remove = row.getByRole('button', {name: '删除会话'});
      await remove.evaluate(button => {
        const menu = button.closest('details');
        const describe = node => node instanceof Element ? node.tagName.toLowerCase() : null;
        window.menuTrace = [];
        for (const type of ['pointerdown', 'pointerup', 'click', 'blur', 'focusout', 'toggle']) {
          document.addEventListener(type, event => {
            window.menuTrace.push({
              event: type, target: describe(event.target), related: describe(event.relatedTarget),
              active: describe(document.activeElement), open: menu.open,
            });
          }, true);
        }
        // Reproduce a touch that removes summary focus without focusing the button.
        button.addEventListener('pointerdown', () => (menu.querySelector('summary')).blur(), { once: true });
      });
      await remove.tap();
      try {
        await dialog.waitFor({ timeout: 2500 });
      } finally {
        console.log(JSON.stringify({ engine, events: await page.evaluate(() => window.menuTrace) }));
      }
      const trace = await page.evaluate(() => window.menuTrace);
      assert.ok(trace.some(event => event.event === 'focusout' && event.related === null));
      assert.ok(trace.some(event => event.event === 'click' && event.target === 'button' && event.open));
      assert.equal(log.filter(event => event.method === 'DELETE').length, 0);
      await dialog.getByRole('button', {name: '取消'}).tap();
      await dialog.waitFor({state: 'hidden'});
      const focusedOnTrigger = () => page.waitForFunction(title => document.activeElement?.closest('.session-entry')
        ?.querySelector('.session-row')?.getAttribute('title') === title && document.activeElement?.tagName === 'SUMMARY', target.title);
      await focusedOnTrigger();
      const menu = row.locator('.session-row-tools');
      const closed = () => menu.locator(':scope > .session-move').waitFor({ state: 'hidden' });
      const other = list.first().locator('summary');
      await open();
      await other.tap();
      await closed();
      await other.press('Escape');
      await open();
      await page.locator('.workspace-stats').tap();
      await closed();
      await action.press('Enter');
      await page.keyboard.press('Tab');
      assert.equal(await row.getByRole('button', {name: '打开会话'}).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await row.getByRole('button', {name: '重命名'}).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Enter');
      const rename = page.getByRole('dialog', {name: '重命名'});
      assert.equal(await rename.locator('input').inputValue(), target.title);
      await page.waitForFunction(() => document.activeElement?.matches('[role="dialog"] input'));
      await page.keyboard.press('Escape');
      await rename.waitFor({state: 'hidden'});
      await focusedOnTrigger();
      await open();
      await row.getByRole('button', {name: '会话信息'}).tap();
      const info = page.getByRole('dialog', {name: '会话信息'});
      await info.getByRole('button').tap();
      await info.waitFor({state: 'hidden'});
      await focusedOnTrigger();
      for (const [label, expected] of [['取消置顶', false], ['置顶', true]]) {
        await open();
        await Promise.all([
          page.waitForResponse(response => response.url().endsWith(`/sessions/${target.id}`) && response.request().method() === 'PATCH'),
          row.getByRole('button', {name: label, exact: true}).tap(),
        ]);
        assert.equal(pinned, expected);
        await closed();
      }
      await open();
      const folder = row.getByRole('combobox');
      await folder.tap();
      assert.equal(await menu.evaluate(el => el.open), true);
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/sessions/${target.id}/folder`)),
        folder.selectOption(''),
      ]);
      assert.equal(target.folder_id, null);
      await closed();
      await open();
      const exportLink = row.getByRole('link', {name: /Markdown/});
      assert.equal(await exportLink.getAttribute('href'), `/api/sessions/${target.id}/export?format=md`);
      // Browser-managed downloads need not pass through Playwright's request routing.
      await exportLink.evaluate(link => {
        link.href = 'data:text/markdown,%23%20Mock%20export';
        link.download = 'mock.md';
      });
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 8000 }),
        exportLink.tap(),
      ]);
      assert.equal(download.suggestedFilename(), 'mock.md');
      await closed();
      await open();
      await row.getByRole('button', {name: '打开会话'}).tap();
      await page.waitForURL(`**/#session/${target.id}`);
      await page.evaluate(() => { location.hash = 'home'; });
      await countIs(40);
    }
    if (detail) {
      await row.locator('.session-row').click();
      await page.waitForURL(`**/#session/${target.id}`);
      await page.locator('.session-details > summary').click();
      await page.getByRole('button', {name: '删除会话'}).click();
    } else {
      await openDeletion();
      if (!baseline) {
        await activate(dialog.getByRole('button', {name: '取消'}));
        assert.equal(log.filter(event => event.method === 'DELETE').length, 0);
        await openDeletion();
      }
    }
    const bounds = await dialog.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= height);
    const scroll = () => page.locator('.home.page-scroll').evaluate(el => el.scrollTop);
    const before = detail ? null : await scroll();
    if (width === 320) {
      const refusalStart = log.length;
      await activate(dialog.getByRole('button', {name: '删除会话'}));
      await dialog.getByRole('alert').filter({ hasText: '模拟：会话正在录音' }).waitFor();
      assert.equal(await row.count(), 1);
      assert.equal(log.slice(refusalStart).filter(event => event.method === 'DELETE').length, 1);
      assert.equal(log.slice(refusalStart).filter(event => event.method === 'GET').length, 0);
    }
    const commitsBefore = await page.evaluate(() => window.workspaceCommits);
    const from = log.length;
    await activate(dialog.getByRole('button', {name: '删除会话'}));
    if (baseline) {
      await dialog.waitFor({state: 'hidden'});
      await countIs(40);
      console.log(JSON.stringify({ baseline, width, height, loaded, before, after: await scroll(),
        commits: await page.evaluate(() => window.workspaceCommits) - commitsBefore, updates: log.slice(from) }));
      await context.close();
      continue;
    }
    await page.getByText('会话已删除。', {exact: true}).waitFor();
    await row.waitFor({state: 'detached'});
    if (failedResource) {
      const retry = page.getByRole('button', {name: '重试同步'});
      await retry.waitFor();
      if (failedResource === 'list') await countIs(loaded - 1);
      const retryStart = log.length;
      await retry.click();
      await retry.waitFor({state: 'hidden'});
      const status = response => response.status === 200 && (failedResource === 'folders'
        ? response.path.endsWith('/session-folders') : response.view === (failedResource === 'list' ? 'workspace' : 'navigation'));
      for (let retryWait = 0; !log.slice(retryStart).some(status) && retryWait < 100; retryWait++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(log.slice(retryStart).length, 1, 'retry only reads the failed resource');
      assert.ok(log.slice(retryStart).some(status));
    }
    await countIs(loaded === 500 ? 499 : loaded);
    releaseStale?.();
    const expected = rows.filter(item => item.id !== target.id).slice(0, loaded).map(item => item.id);
    assert.deepEqual(await list.evaluateAll(nodes => nodes.map(node => node.dataset.sessionId)), expected);
    assert.match(await page.locator('.workspace-stats strong').textContent(), new RegExp(`^${rows.length - 1}\\s`));
    if (!detail) assert.ok(Math.abs(await scroll() - before) < 240, `scroll preserved at ${width}×${height}`);
    if (loaded === 80) {
      await page.goBack();
      await page.waitForURL('**/#home');
      assert.equal(await page.locator('.session-view').count(), 0);
    }
    assert.deepEqual(errors, []);
    const updates = log.slice(from);
    if (width === 1366) {
      assert.equal(await page.getByLabel('搜索会话与字幕').inputValue(), 'Mock session');
      assert.equal(await sort.inputValue(), 'oldest');
      for (const {query} of updates.filter(event => event.view === 'workspace')) {
        const params = new URLSearchParams(query);
        assert.equal(params.get('q'), 'Mock session');
        assert.equal(params.get('folder_id'), 'folder');
        assert.equal(params.get('sort'), 'oldest');
      }
    }
    assert.equal(updates.filter(event => event.method === 'DELETE').length, 1);
    assert.equal(updates.filter(event => event.method === 'GET' && event.path === `/sessions/${target.id}` && event.status === 200).length, 0);
    console.log(JSON.stringify({ width, height, loaded, detail, before, after: await scroll(),
      commits: await page.evaluate(() => window.workspaceCommits) - commitsBefore, updates }));
    await context.close();
  }
  if (!baseline && !menuOnly) {
    const page = await browser.newPage();
    const old = { id: 'old-session', title: 'Previous account data', kind: 'classroom', mode: 'demo',
      status: 'idle', created_at: '2026-12-01T00:00:00Z' };
    const next = { ...old, id: 'new-session', title: 'Current account data' };
    let changed = false;
    let start, release, delivered;
    const started = new Promise(resolve => { start = resolve; });
    const released = new Promise(resolve => { release = resolve; });
    const returned = new Promise(resolve => { delivered = resolve; });
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname.slice(4);
      const view = url.searchParams.get('view');
      const active = changed ? next : old;
      let value = [];
      if (path === '/auth/me' || path === '/auth/login')
        value = {id: active.id, username: active.id};
      if (path === '/auth/logout') { changed = true; value = {ok: true}; }
      if (path === '/settings') value = { ui_language: 'zh-CN', theme: 'light' };
      if (view === 'workspace') value = { items: [active], total: 1, real: 0, captured_ms: 0, next_offset: null };
      if (view === 'navigation') value = { pinned: [active], recent: [active] };
      const held = view === 'navigation' && !changed;
      if (held) { start(); await released; }
      await route.fulfill({ json: value });
      if (held) delivered();
    });
    await page.goto(`${origin}/#home`);
    await started;
    await page.locator('.session-row[title="Previous account data"]').waitFor();
    await page.getByRole('button', {name: '账户菜单'}).click();
    await page.getByRole('button', {name: '退出登录'}).click();
    await page.getByLabel('用户名').fill('mock-user');
    await page.getByLabel('密码').fill('mock-password');
    await page.getByRole('button', {name: '进入工作台'}).click();
    await page.locator('.session-row[title="Current account data"]').waitFor();
    release();
    await returned;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => !document.body.textContent.includes('Previous account data'));
    assert.equal(await page.getByText('Previous account data').count(), 0);
    console.log('Account isolation: late previous-account navigation response discarded');
    await page.close();
  }
} finally {
  await browser.close();
}
