/* =====================================================================
 * ZA量化 桌面端主进程（Electron 壳 · 纯 C 直连统一架构）
 * - 支持内嵌独立打包后端（resources/backend/ZA量化.exe）或本地 Python 环境；
 * - 启动后端时强制传 --no-browser，杜绝额外弹出系统浏览器标签页；
 * - 深色窗口底色 #0c1015，启动零白屏闪烁；单实例/端口冲突清晰诊断。
 * ===================================================================== */

const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn, execFileSync } = require("child_process");
const { readServerConfig, probeServer, resolvePythonCandidates, createTailBuffer } = require("./backend");

const PROJECT_DIR = path.join(__dirname, "..");
const LAUNCHER = path.join(PROJECT_DIR, "launcher.py");
// 打包目录可能只读。指定独立用户目录时，日志也必须留在该目录内。
const useProfileLog = app.isPackaged || app.commandLine.hasSwitch("user-data-dir");
const BACKEND_LOG = path.join(useProfileLog ? app.getPath("userData") : __dirname, "backend.log");
const BUNDLED_EXE = process.resourcesPath
  ? path.join(process.resourcesPath, "backend", "ZA量化.exe")
  : "";

let backendProcess = null;
const backendTail = createTailBuffer(40);

function killProcess(child) {
  // 只清理本窗口仍在运行的子进程，避免用已退出进程的旧 PID 结束别的应用。
  if (!child?.pid || child.killed || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true,
      });
    } catch {
      try { child.kill(); } catch {}
    }
  } else {
    try { child.kill(); } catch {}
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logBackend(line) {
  const stamped = `[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${line}`;
  backendTail.push(stamped);
  console.log(`[后端] ${stamped}`);
  try { fs.appendFileSync(BACKEND_LOG, stamped + "\n"); } catch {}
}

// 路线名来自占用端口的其他程序，和日志一样仅作为文本显示。
function escapeText(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function spawnBackend(candidate) {
  return new Promise((resolve) => {
    logBackend(`尝试启动：${candidate.cmd} ${candidate.args.join(" ")}（来源：${candidate.source}）`);
    let child;
    try {
      child = spawn(candidate.cmd, candidate.args, {
        cwd: PROJECT_DIR,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      logBackend(`启动异常：${error.message}`);
      return resolve(null);
    }
    // spawn 事件确认启动成功，不再用固定延时猜测解释器是否可用。
    backendProcess = child;
    child.once("spawn", () => resolve(child));
    child.on("error", (error) => {
      logBackend(`进程错误：${error.message}`);
      resolve(null);
    });
    child.stdout.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => logBackend(l)));
    child.stderr.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => logBackend(`[stderr] ${l}`)));
    child.on("exit", (code, signal) => logBackend(`后端退出：code=${code} signal=${signal ?? "-"}`));
  });
}

async function ensureServer(server) {
  const existing = await probeServer(server.url);
  if (existing.state === "zaquant") {
    console.log("[ZA量化] 检测到本机后端已在运行，直接复用");
    return existing;
  }
  if (existing.state === "occupied") {
    console.log(`[ZA量化] 端口 ${server.port} 被其他程序占用`);
    return existing;
  }

  console.log("[ZA量化] 正在后台启动行情与评估服务…");
  const candidates = resolvePythonCandidates(PROJECT_DIR, LAUNCHER, fs.existsSync, {
    bundledExe: BUNDLED_EXE,
    extraArgs: ["--no-browser"],
  });

  for (const candidate of candidates) {
    const child = await spawnBackend(candidate);
    if (!child) continue;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const probe = await probeServer(server.url);
      if (probe.state === "zaquant") {
        console.log("[ZA量化] 后端已就绪");
        return probe;
      }
      if (probe.state === "occupied") return probe;
      if (child.exitCode !== null || child.signalCode !== null) break;
    }
    if (child.exitCode === null) killProcess(child);
  }
  return { state: "failed" };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: process.env.ZA_DESKTOP_HIDDEN !== "1",
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: "#0c1015",
    title: "ZA量化",
    icon: path.join(__dirname, "..", "assets", "icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  // 深色过渡页，避免等待后端期间白屏
  await win.loadURL(
    "data:text/html;charset=utf-8," +
      encodeURIComponent(`<!DOCTYPE html><html lang="zh-CN"><body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0c1015;color:#8b96a3;font-family:'Microsoft YaHei UI',sans-serif;">
      <div style="font-size:22px;font-weight:800;color:#e8edf2;letter-spacing:1px;margin-bottom:8px;">ZA量化</div>
      <div style="font-size:13px;">正在启动本地行情与评估引擎…</div></body></html>`)
  );

  let server;
  try {
    server = readServerConfig(PROJECT_DIR);
  } catch {
    // 配置内容可能包含账号和密码，解析异常不回显原文。
    logBackend("无法读取服务配置，请检查 JSON 格式、server.host 和 server.port。");
  }
  const result = server ? await ensureServer(server) : { state: "failed" };
  if (result.state === "zaquant") {
    await win.loadURL(server.url);
  } else if (result.state === "occupied") {
    const owner = result.route ? `<p>占用路线：${escapeText(result.route)}</p>` : "";
    await win.loadURL(
      "data:text/html;charset=utf-8," +
        encodeURIComponent(`<!DOCTYPE html><html lang="zh-CN"><body style="background:#0c1015;color:#cfd6de;font-family:'Microsoft YaHei UI',sans-serif;text-align:center;padding-top:140px;">
        <h2 style="color:#e0a93c;">ZA量化 · 端口被占用（${server.port}）</h2>
        ${owner}
        <p style="color:#8b96a3;line-height:1.8;">请关闭占用端口 ${server.port} 的程序后重试，或在配置文件中修改 server.port。</p>
        </body></html>`)
    );
  } else {
    const tail = escapeText(backendTail.text());
    await win.loadURL(
      "data:text/html;charset=utf-8," +
        encodeURIComponent(`<!DOCTYPE html><html lang="zh-CN"><body style="background:#0c1015;color:#cfd6de;font-family:'Microsoft YaHei UI',sans-serif;padding:40px 56px;">
        <h2 style="color:#ef5350;">ZA量化 · 本地引擎启动失败</h2>
        <p style="color:#8b96a3;font-size:13px;">完整日志：<b>${escapeText(BACKEND_LOG)}</b></p>
        <pre style="background:#131820;border:1px solid #252e3a;border-radius:8px;padding:12px;font-size:12px;max-height:380px;overflow:auto;white-space:pre-wrap;color:#e8edf2;">${tail || "（无输出）"}</pre>
        <p style="font-size:12px;color:#8b96a3;">请检查 Python 环境（pip install -r requirements.txt）或 config.json 配置。</p>
        </body></html>`)
    );
  }

  win.on("page-title-updated", (event) => {
    event.preventDefault();
    win.setTitle("ZA量化");
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (backendProcess) {
    console.log("[ZA量化] 关闭后端服务");
    killProcess(backendProcess);
    backendProcess = null;
  }
});
