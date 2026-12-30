/* =====================================================================
 * backend.test.js —— 桌面后端探测逻辑单元测试（node 直接运行）
 * ===================================================================== */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readServerConfig, probeServer, resolvePythonCandidates, createTailBuffer } = require("../backend");

let passed = 0;

// 1) 项目里有 .venv：venv 排第一，py/python 保留为兜底
{
  const exists = (p) => p.includes(".venv");
  const candidates = resolvePythonCandidates("P", "L", exists);
  assert.strictEqual(candidates[0].source, "venv");
  assert.strictEqual(candidates[0].cmd, path.join("P", ".venv", "Scripts", "python.exe"));
  assert.deepStrictEqual(candidates[0].args, ["L"]);
  assert.strictEqual(candidates.length, 3);
  assert.strictEqual(candidates[1].cmd, "py");
  assert.strictEqual(candidates[2].cmd, "python");
  passed += 1;
  console.log("ok 1 - venv 存在时排第一，后续兜底保留");
}

// 2) 无 venv 时 py -3 -> python 兜底
{
  const candidates = resolvePythonCandidates("P", "L", () => false);
  assert.strictEqual(candidates.length, 2);
  assert.strictEqual(candidates[0].cmd, "py");
  assert.deepStrictEqual(candidates[0].args, ["-3", "L"]);
  assert.strictEqual(candidates[1].cmd, "python");
  assert.deepStrictEqual(candidates[1].args, ["L"]);
  passed += 1;
  console.log("ok 2 - 无 venv 时 py -3 → python 兜底");
}

// 3) 尾部缓冲容量裁剪与清空
{
  const buf = createTailBuffer(3);
  for (const line of ["a", "b", "c", "d"]) buf.push(line);
  assert.strictEqual(buf.text(), "b\nc\nd");
  buf.clear();
  assert.strictEqual(buf.text(), "");
  passed += 1;
  console.log("ok 3 - 尾部缓冲容量裁剪与清空");
}

// 4) 打包内置后端 exe 最优先，且透传 --no-browser 参数
{
  const bundled = path.join("R", "backend", "ZA量化.exe");
  const exists = (p) => p === bundled || p.includes(".venv");
  const candidates = resolvePythonCandidates("P", "L", exists, {
    bundledExe: bundled,
    extraArgs: ["--no-browser"],
  });
  assert.strictEqual(candidates[0].source, "bundled");
  assert.strictEqual(candidates[0].cmd, bundled);
  assert.deepStrictEqual(candidates[0].args, ["--no-browser"]);
  assert.deepStrictEqual(candidates[1].args, ["L", "--no-browser"]);
  assert.deepStrictEqual(candidates[2].args, ["-3", "L", "--no-browser"]);
  assert.deepStrictEqual(candidates[3].args, ["L", "--no-browser"]);
  passed += 1;
  console.log("ok 4 - 内置打包后端最优先且透传 --no-browser");
}

// 5) 相对路径以项目目录为准。损坏的配置不允许悄悄回退到真实服务。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "za-config-"));
  try {
    assert.strictEqual(readServerConfig(dir, "").url, "http://127.0.0.1:8000");
    const file = path.join(dir, "test.json");
    fs.writeFileSync(file, JSON.stringify({ server: { host: " localhost ", port: "34567" } }));
    assert.strictEqual(readServerConfig(dir, "test.json").url, "http://localhost:34567");
    fs.writeFileSync(file, '{"server":{"port":65536}}');
    assert.throws(() => readServerConfig(dir, file), /端口/);
    fs.writeFileSync(file, "{");
    assert.throws(() => readServerConfig(dir, file), SyntaxError);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
  passed += 1;
  console.log("ok 5 - 独立配置路径、默认值与无效配置");
}

(async () => {
  // 6) 请求由测试注入，不会访问本机正在运行的任何服务。
  const url = "http://127.0.0.1:34567";
  for (const connected of [true, false]) {
    const probe = await probeServer(url, async () => Response.json({ route: "C 直连版", connected }));
    assert.strictEqual(probe.state, "zaquant");
  }
  const other = await probeServer(url, async () => Response.json({ route: "AB 协程版", connected: true }));
  assert.deepStrictEqual(other, { state: "occupied", route: "AB 协程版" });
  for (const response of [
    Response.json({ route: "C 直连版", connected: "false" }),
    Response.json({ connected: false }),
    Response.json({ route: "C 直连版", connected: true }, { status: 503 }),
    new Response("<html>其他服务</html>"),
  ]) {
    assert.strictEqual((await probeServer(url, async () => response)).state, "occupied");
  }
  passed += 1;
  console.log("ok 6 - 同路线复用、异路线及非状态响应识别");

  // 7) 拒绝连接表示未监听，已建立连接后超时或被重置都不能判定端口空闲。
  for (const [code, expected] of [
    ["ECONNREFUSED", "free"], ["ECONNRESET", "occupied"], ["ETIMEDOUT", "occupied"],
  ]) {
    const probe = await probeServer(url, async () => {
      throw new TypeError("fetch failed", { cause: { code } });
    });
    assert.strictEqual(probe.state, expected);
  }
  passed += 1;
  console.log("ok 7 - 端口空闲、连接重置与探测超时");
  console.log(`\n共 ${passed} 组断言全部通过`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
