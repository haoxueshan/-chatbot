// Real FastAPI, SQLAdmin and Vite build. Each browser gets a fresh temporary SQLite database.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const frontend = fileURLToPath(new URL("../../", import.meta.url));
const backend = resolve(frontend, "../backend");
const python = process.env.P9_PYTHON || resolve(backend, process.platform === "win32"
  ? "../.venv/Scripts/python.exe" : "../.venv/bin/python");
const bootstrap = `
import os
from fastapi.staticfiles import StaticFiles
import uvicorn
from app.config import settings
from app.db import init_db, SessionLocal
from app.main import app
from app.models import Administrator, User, UserDeletionJob
from app.services.accounts import hasher
init_db()
with SessionLocal() as db:
    encoded = hasher.hash(os.environ['P9_BROWSER_PASSWORD'])
    admin = Administrator(username='browser_manager', password_hash=encoded)
    db.add(admin)
    db.add_all(User(username=f'fixture_{i:02d}', password_hash=encoded) for i in range(42))
    failed = User(username='retry_fixture', password_hash=encoded, status='deletion_failed')
    db.add(failed)
    db.flush()
    db.add(UserDeletionJob(target_user_id=failed.id, requested_by_admin_id=admin.id,
                           status='failed', error='cleanup_failed'))
    db.commit()
app.mount('/', StaticFiles(directory=os.environ['P9_FRONTEND_DIST'], html=True))
uvicorn.run(app, host='127.0.0.1', port=int(os.environ['P9_PORT']), log_level='error')
`;

async function listenPort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()));
  return port;
}

async function waitForServer(origin, server) {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null || server.signalCode !== null) break;
    const response = await fetch(`${origin}/api/health`).catch(() => null);
    if (response?.ok) return;
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error("The isolated API did not start");
}

async function submitAdmin(page, button, endpoint) {
  const [response] = await Promise.all([
    page.waitForResponse(value => value.url().endsWith(endpoint) && value.request().method() === "POST"),
    page.getByRole("button", { name: button, exact: true }).tap(),
  ]);
  assert.equal(response.status(), 303, `SQLAdmin form ${endpoint}`);
  await page.waitForURL(new URL(response.headers().location, page.url()).href);
}

async function exercise(engine) {
  const temporaryRoot = resolve(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, "classbridge-p9-browser-"));
  const port = await listenPort();
  const origin = `http://127.0.0.1:${port}`;
  const password = randomUUID().slice(0, 8);
  const adminPassword = randomUUID().repeat(3).slice(0, 100);
  const personalPassword = randomUUID();
  const temporaryPassword = randomUUID();
  const newPassword = randomUUID();
  const registration = "浏览器한국";
  const server = spawn(python, ["-c", bootstrap], { cwd: backend, stdio: ["ignore", "ignore", "inherit"], env: {
    ...process.env, DATABASE_URL: `sqlite:///${join(directory, "browser.db").replaceAll("\\", "/")}`,
    DATA_DIR: directory, ENVIRONMENT: "development", TASK_MODE: "local", STORAGE_BACKEND: "local",
    COOKIE_SECURE: "false", DASHSCOPE_API_KEY: "", SONIOX_API_KEY: "", ASR_DIAGNOSTICS_ENABLED: "false",
    REGISTRATION_ENABLED: "true", ADMIN_ENABLED: "true", ADMIN_ALLOWED_ORIGINS: origin, ALLOWED_ORIGINS: origin,
    ADMIN_SESSION_SECRET: randomUUID(), P9_BROWSER_PASSWORD: adminPassword, P9_PORT: String(port),
    PASSWORD_MIN_LENGTH: "8", PASSWORD_MAX_LENGTH: "64",
    P9_FRONTEND_DIST: resolve(frontend, "dist"), PYTHONUTF8: "1",
  } });
  const exited = new Promise(done => { server.once("exit", done); server.once("error", done); });
  let browser;
  try {
    await waitForServer(origin, server);
    browser = await playwright[engine].launch();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await page.getByRole("button", { name: "没有账户？立即注册" }).click();
    await page.getByRole("textbox", { name: "用户名" }).fill(registration);
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByLabel("确认密码").fill("mismatched");
    await page.getByRole("button", { name: "创建账户", exact: true }).click();
    await page.getByRole("alert").getByText("两次输入的密码不同。").waitFor();
    await page.getByRole("button", { name: "显示密码" }).click();
    assert.equal(await page.getByLabel("密码", { exact: true }).getAttribute("type"), "text");
    await page.getByLabel("确认密码").fill(password);
    await page.getByRole("button", { name: "创建账户", exact: true }).click();
    await page.getByText("注册成功，请登录。").waitFor();
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByRole("button", { name: "进入工作台" }).click();
    await page.getByRole("button", { name: "账户菜单" }).click();
    await page.getByRole("button", { name: "账户信息" }).click();
    await page.getByRole("dialog").getByText("最近登录").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "账户菜单" }).click();
    await page.getByRole("button", { name: "修改密码" }).click();
    await page.getByLabel("当前密码").fill(password);
    await page.getByLabel("新密码").fill(personalPassword);
    await page.getByLabel("确认密码").fill(personalPassword);
    await page.getByRole("button", { name: "修改密码" }).click();
    await page.getByText("密码已更新，请重新登录。").waitFor();
    await page.getByLabel("用户名").fill(registration);
    await page.getByLabel("密码", { exact: true }).fill(personalPassword);
    await page.getByRole("button", { name: "进入工作台" }).click();
    await page.getByRole("button", { name: "账户菜单" }).waitFor();

    const admin = await context.newPage();
    await admin.goto(origin + "/admin/");
    await admin.getByLabel("管理员用户名").fill("browser_manager");
    await admin.getByLabel("管理员密码").fill(adminPassword);
    await admin.getByRole("button", { name: "登录", exact: true }).click();
    await admin.getByRole("link", { name: "用户管理" }).click();
    await admin.locator(".pagination").getByRole("link", { name: "2", exact: true }).click();
    await admin.waitForURL(/page=2/);
    await admin.getByRole("link", { name: "用户名", exact: true }).click();
    await admin.waitForURL(/sortBy=username/);
    await admin.locator("#search-input").fill(registration);
    await admin.locator("#search-button").click();
    const row = admin.getByRole("row").filter({ hasText: registration });
    await row.locator('a[href*="/details/"]').click();
    const details = admin.url();
    for (const viewport of [{ width: 1194, height: 834 }, { width: 834, height: 1194 }]) {
      await admin.setViewportSize(viewport);
      await admin.getByRole("link", { name: "预览和删除账户" }).waitFor({ state: "visible" });
      assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }
    await admin.setViewportSize({ width: 390, height: 844 });
    await admin.getByRole("link", { name: "禁用账户" }).tap();
    await submitAdmin(admin, "确认禁用账户", "/manage/disable");
    await admin.getByText("已禁用", { exact: true }).waitFor();
    assert.equal((await page.request.get(origin + "/api/auth/me")).status(), 401);
    await admin.getByRole("link", { name: "启用账户" }).tap();
    await submitAdmin(admin, "确认启用账户", "/manage/enable");
    await admin.getByRole("link", { name: "重置密码" }).tap();
    await admin.getByLabel("临时密码（8–64 字符）").fill(temporaryPassword);
    await admin.getByLabel("确认临时密码").fill(temporaryPassword);
    await admin.getByLabel("当前管理员密码").fill(adminPassword);
    await submitAdmin(admin, "确认重置密码", "/manage/reset");
    await page.reload();
    await page.getByLabel("用户名").fill(registration);
    await page.getByLabel("密码", { exact: true }).fill(temporaryPassword);
    const [login] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/auth/login")),
      page.getByRole("button", { name: "进入工作台" }).click(),
    ]);
    assert.equal(login.status(), 200, "Temporary password login response");
    assert.equal((await login.json()).must_change_password, true);
    await page.getByText("请先修改临时密码，再重新登录。").waitFor();
    assert.equal((await page.request.get(origin + "/api/sessions")).status(), 403);
    await page.getByLabel("当前密码").fill(temporaryPassword);
    await page.getByLabel("新密码").fill(newPassword);
    await page.getByLabel("确认密码").fill(newPassword);
    await page.getByRole("button", { name: "修改密码" }).click();
    await page.getByText("密码已更新，请重新登录。").waitFor();
    await page.getByLabel("用户名").fill(registration);
    await page.getByLabel("密码", { exact: true }).fill(newPassword);
    await page.getByRole("button", { name: "进入工作台" }).click();
    await page.getByRole("button", { name: "账户菜单" }).waitFor();
    await admin.getByRole("link", { name: "撤销全部登录" }).tap();
    await submitAdmin(admin, "确认撤销全部登录", "/manage/revoke");
    assert.equal((await page.request.get(origin + "/api/auth/me")).status(), 401);
    await admin.goto(details);
    await admin.getByRole("link", { name: "预览和删除账户" }).tap();
    await admin.getByText("正式译文").waitFor();
    await admin.getByLabel("输入目标用户名确认").fill(registration);
    await admin.getByLabel("我确认此删除无法撤销").check();
    await admin.getByLabel("当前管理员密码").fill(adminPassword);
    await submitAdmin(admin, "确认永久删除账户", "/manage/delete");
    await admin.waitForURL(/user-deletion-job\/details/);
    for (let i = 0; i < 12 && !await admin.getByText("已完成", { exact: true }).count(); i++) {
      await new Promise(done => setTimeout(done, 600));
      await admin.reload();
    }
    await admin.getByText("已完成", { exact: true }).first().waitFor();

    await admin.goto(origin + "/admin/user-deletion-job/list");
    await admin.getByRole("row").filter({ hasText: "清理失败" }).locator('a[href*="/details/"]').click();
    await admin.getByRole("link", { name: "重试清理" }).tap();
    await admin.getByLabel("当前管理员密码").fill(adminPassword);
    await submitAdmin(admin, "确认重试文件及账户清理", "/manage/retry");
    await admin.goto(origin + "/admin/logout");
    await submitAdmin(admin, "确认退出", "/admin/logout");
    await admin.waitForURL(/\/admin\/login$/);
    await page.route("**/api/auth/registration-policy", route => route.fulfill({
      json: { enabled: false, username_min_length: 3, username_max_length: 32, password_min_length: 8, password_max_length: 64 },
    }));
    await page.reload();
    await page.getByText("自主注册暂未开放。").waitFor();
    assert.equal(await page.getByRole("button", { name: "没有账户？立即注册" }).count(), 0);
    console.log(`PASS ${engine}: registration, password reset, isolated SQLAdmin, deletion and retry`);
  } finally {
    await browser?.close();
    server.kill();
    await exited;
    if (dirname(resolve(directory)) === temporaryRoot && basename(directory).startsWith("classbridge-p9-browser-")) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

for (const engine of (process.env.AUDIT_BROWSER || "chromium,webkit").split(",")) await exercise(engine);
