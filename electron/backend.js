/* =====================================================================
 * backend.js —— 桌面端后端进程探测逻辑 + 尾部日志缓冲（纯 Node 可单测）
 * ===================================================================== */

const path = require("path");
const fs = require("fs");

/**
 * 和 launcher.py 一样以项目目录为工作目录，允许用 TQ_GATEWAY_CONFIG 指定配置。
 * 首次启动时文件可能尚未生成。已有配置解析失败则由窗口提示，避免误连默认端口。
 */
function readServerConfig(projectDir, override = process.env.TQ_GATEWAY_CONFIG) {
  const filename = path.resolve(projectDir, override || "config.json");
  const config = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, "utf8")) : {};
  const host = (config.server?.host ?? "127.0.0.1").trim();
  const port = Number(config.server?.port ?? 8000);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("无效的服务地址或端口");
  }
  return { port, url: `http://${host}:${port}` };
}

/**
 * 旧协程路线也会返回 connected。只有状态接口同时声明当前路线和布尔连接状态时
 * 才能复用，未登录（connected=false）的本路线服务同样有效。
 * HTML、重定向和超时都不能证明端口空闲，只有明确拒绝连接才拉起后端。
 */
async function probeServer(url, request = fetch) {
  try {
    const response = await request(`${url}/api/v1/status`, {
      signal: AbortSignal.timeout(1500),
      redirect: "manual",
    });
    if (response.status !== 200) return { state: "occupied" };
    const data = await response.json();
    const route = typeof data?.route === "string" ? data.route : "";
    if (route === "C 直连版" && typeof data.connected === "boolean") {
      return { state: "zaquant" };
    }
    return { state: "occupied", route };
  } catch (error) {
    return { state: error.cause?.code === "ECONNREFUSED" ? "free" : "occupied" };
  }
}

/**
 * 生成后端启动候选链（按优先级）：
 *  0) 若存在打包内置的独立后端可执行文件（如 extraResources/backend/ZA量化.exe），最优先；
 *  1) 项目虚拟环境 .venv/Scripts/python.exe；
 *  2) Windows py -3 启动器；
 *  3) 系统 PATH 中的 python。
 *
 * @param {string} projectDir  项目根目录
 * @param {string} launcherPath launcher.py 绝对路径
 * @param {(p: string) => boolean} existsSync 文件存在性检查（便于单测注入）
 * @param {{bundledExe?: string, extraArgs?: string[]}} [options]
 */
function resolvePythonCandidates(projectDir, launcherPath, existsSync = fs.existsSync, options = {}) {
  const candidates = [];
  const extra = Array.isArray(options.extraArgs) ? options.extraArgs : [];

  if (options.bundledExe && existsSync(options.bundledExe)) {
    candidates.push({ cmd: options.bundledExe, args: [...extra], source: "bundled" });
  }

  const venvPython = path.join(projectDir, ".venv", "Scripts", "python.exe");
  if (existsSync(venvPython)) {
    candidates.push({ cmd: venvPython, args: [launcherPath, ...extra], source: "venv" });
  }
  candidates.push({ cmd: "py", args: ["-3", launcherPath, ...extra], source: "py-launcher" });
  candidates.push({ cmd: "python", args: [launcherPath, ...extra], source: "path" });
  return candidates;
}

/**
 * 最近 N 行日志缓冲：启动失败页直接展示尾部日志。
 */
function createTailBuffer(capacity = 40) {
  const lines = [];
  return {
    push(line) {
      lines.push(line);
      while (lines.length > capacity) lines.shift();
    },
    text() {
      return lines.join("\n");
    },
    clear() {
      lines.length = 0;
    },
  };
}

module.exports = { readServerConfig, probeServer, resolvePythonCandidates, createTailBuffer };
