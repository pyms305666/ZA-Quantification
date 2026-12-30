/* =====================================================================
 * npm run test:gui —— Playwright 驱动隐藏的真实 Electron 与本地 Python 后端。
 * 动态分配回环端口，每个窗口独占用户目录，禁用真实账号、密钥环和行情缓存。
 * ===================================================================== */

const assert = require("assert");
const { once } = require("events");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { setTimeout: sleep } = require("timers/promises");
const { _electron } = require("playwright-core");
const { probeServer } = require("../backend");

const HOST = "127.0.0.1";
const APP_DIR = path.join(__dirname, "..");

// 由启动窗口持有后端，再启动第二个独立窗口验证复用，两个窗口都要能独立关闭。
async function withWindow(dir, name, check) {
  const profile = path.join(dir, name);
  const app = await _electron.launch({
    executablePath: require("electron"),
    cwd: APP_DIR,
    args: [`--user-data-dir=${profile}`, "--disable-background-networking", "--no-proxy-server", "."],
    env: {
      ...process.env,
      ZA_DESKTOP_HIDDEN: "1",
      TQ_GATEWAY_CONFIG: path.join(dir, "config.json"),
      TQ_GATEWAY_CREDENTIALS: path.join(dir, "credentials.json"),
      TQ_GATEWAY_WATCHLIST: path.join(dir, "watchlist.json"),
      TQ_GATEWAY_CACHE: path.join(dir, "cache"),
      TQ_GATEWAY_KEYRING: "off",
      TQ_ACCOUNT: "",
      TQ_PASSWORD: "",
      NO_PROXY: HOST,
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  try {
    const win = await app.firstWindow();
    assert.strictEqual(await app.evaluate(({ app }) => app.getPath("userData")), profile);
    assert.strictEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
    await check(win);
  } finally {
    await app.close();
  }
}

async function run(dir) {
  // 先占用系统分配的端口，返回另一路线的合法状态。服务名中的标签必须原样显示。
  const route = "AB 协程版 <b>测试</b>";
  const fake = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ route, connected: true }));
  });
  fake.listen(0, HOST);
  await once(fake, "listening");
  const { port } = fake.address();
  const url = `http://${HOST}:${port}`;
  try {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ server: { host: HOST, port } }));
    await withWindow(dir, "conflict", async (win) => {
      // 首次 DOM 就绪可能仍是过渡页，等待实际状态页的标题。
      await win.waitForSelector("h2", { timeout: 15_000 });
      const title = await win.locator("h2").innerText();
      assert.ok(title.includes("端口被占用") && title.includes(String(port)), "应提示实际占用端口");
      assert.ok((await win.locator("body").innerText()).includes(route), "应显示占用者路线名原文");
      assert.strictEqual(await win.locator("p b").count(), 0);
      console.log("ok 1 - 另一条路线占用端口，显示端口与路线名");
    });
  } finally {
    await new Promise((resolve) => fake.close(resolve));
  }

  // 释放刚才占用的临时端口后，真实后端应由首个窗口创建，后续窗口只复用。
  await withWindow(dir, "owner", async (win) => {
    await win.waitForSelector("#st-ws, h2:has-text('启动失败'), h2:has-text('端口被占用')", { timeout: 90_000 });
    assert.strictEqual(new URL(win.url()).origin, url, "主界面应加载临时后端");
    await win.waitForSelector("#st-ws");
    await win.waitForSelector("#auth-modal:not(.hidden)");
    const auth = await (await fetch(url + "/api/v1/auth")).json();
    assert.strictEqual(auth.configured, false, "测试不应有账号凭据");
    assert.ok(fs.existsSync(path.join(dir, "owner", "backend.log")), "后端日志应写入独立用户目录");
    console.log("ok 2 - 自动拉起无账号后端并加载主界面及登录框");

    await withWindow(dir, "guest", async (guest) => {
      await guest.waitForSelector("#st-ws", { timeout: 15_000 });
      assert.strictEqual(new URL(guest.url()).origin, url);
      assert.ok(!fs.existsSync(path.join(dir, "guest", "backend.log")), "复用窗口不应再次启动后端");
    });
    assert.strictEqual((await probeServer(url)).state, "zaquant", "复用窗口退出不应关闭已有服务");
    console.log("ok 3 - 第二个窗口复用同一路线，退出时保留原服务");
  });

  // 必须等到明确拒绝连接。HTTP 错误或探测超时都不等于进程已退出。
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (await probeServer(url)).state !== "free") await sleep(200);
  assert.strictEqual((await probeServer(url)).state, "free", "启动窗口退出后应释放端口");
  console.log("ok 4 - 启动窗口退出时清理自建后端并释放临时端口");
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "za-electron-"));
  try {
    await run(dir);
  } finally {
    // Windows 上 Chromium 文件句柄可能在窗口关闭后稍晚释放。
    fs.rmSync(dir, { recursive: true, maxRetries: 5 });
  }
  console.log("\nGUI 测试全部通过");
})().catch((error) => {
  console.error("GUI 测试失败:", error.message);
  process.exitCode = 1;
});
