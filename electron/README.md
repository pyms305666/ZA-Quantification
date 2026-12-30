# ZA量化 桌面端（Electron）

Electron 是 Web UI 的桌面壳。它通过 HTTP/WebSocket 访问 Python 后端，不负责实现行情协议本身。

```text
Electron 窗口
    │ fetch / WebSocket
    ▼
Python Starlette + Uvicorn（默认 127.0.0.1:8000）
    │
    └─ tqdiff DIFF 客户端 → 天勤行情服务
```

## 运行

从 Electron 启动时，桌面壳和 Python 后端默认读取项目根目录下的 `config.json`。可通过 `TQ_GATEWAY_CONFIG` 指定其他配置，相对路径从项目根目录解析。桌面壳按 `server.host` 和 `server.port` 探测后端。

- 状态接口返回 `C 直连版` 且 `connected` 为布尔值时，直接复用服务。关闭复用窗口会保留该服务。
- 端口空闲时，优先启动 `resources/backend/ZA量化.exe`。若没有内置后端，依次尝试项目 `.venv/Scripts/python.exe`、`py -3` 和系统 `python` 执行 `launcher.py`。所有启动方式都传入 `--no-browser`，启动窗口退出时会清理自建后端。
- 端口被其他服务占用时，显示端口号和可识别的路线名。状态接口超时或返回无效内容时也会停止启动，请先检查服务是否正常响应。

```powershell
Set-Location electron
npm install
npm start
```

开发时后端日志默认写入 `electron/backend.log`。打包运行或指定 `--user-data-dir` 时，日志保存在 Electron 用户目录下的 `backend.log`。启动失败页显示日志路径和最近 40 行输出。

排查启动失败时，可在项目根目录单独运行后端。

```powershell
python -m pip install -r requirements.txt
python launcher.py
```

然后再执行 `npm start`，这样可以直接看到 Python 后端的错误输出。

## 测试

```powershell
Set-Location electron
npm test             # 启动候选、日志缓冲、独立配置及端口探测
npm run test:gui     # 真实 Electron 窗口和本机 Python 后端的启动与退出
npm run test:decision-ui  # 浏览器中验证决策页面
```

`test:gui` 使用 Playwright 驱动隐藏的 Electron 窗口，在本机回环地址动态分配测试端口。每次运行都使用临时配置、独立用户目录和空账号，禁用系统密钥环，隔离凭据、自选和行情缓存。测试需要可运行的本地 Python 后端，无需登录天勤。

测试先模拟其他路线占用端口，再验证无账号启动、第二个窗口复用服务和启动窗口退出后释放端口。该测试覆盖本地服务的生命周期，实时行情连接需要单独验证。

## 打包限制

```powershell
npm install --save-dev electron-builder
npx electron-builder --win portable
```

上述命令默认只打包桌面壳。要在没有 Python 环境的电脑上运行，还需将 PyInstaller 后端及其依赖和资源放入安装包的 `resources/backend/`，并在目标环境验证启动、主页面加载和退出清理。
