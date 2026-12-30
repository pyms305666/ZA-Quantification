"""ZA量化 桌面启动器（纯 C 直连版统一入口）。

启动流程：
1. 首次运行自动从模板生成 config.json；
2. 探测本地服务：已有 ZA量化 在运行 → 直接打开页面复用（除非 --no-browser）；
3. 启动本地 Starlette + Uvicorn 行情与评估网关服务；
4. 非 --no-browser 模式下自动打开默认浏览器；Electron 壳使用 --no-browser 托管后端。
"""

from __future__ import annotations

import argparse
import os
import sys
import threading
import time
import webbrowser
from pathlib import Path
from urllib.parse import quote

# PyInstaller console=False (windowed) 模式下 sys.stdout/stderr 为 None，
# uvicorn 默认日志格式化器调用 stream.isatty() 会崩溃，必须在启动前兜底重定向。
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")

import requests
import uvicorn

from api.http import ROUTE_NAME, create_app
from config import app_version, load_config


def resource_path(name: str) -> Path:
    """PyInstaller 打包后资源在 sys._MEIPASS 内，开发时在项目根目录。"""
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
    return base / name


def ensure_config() -> None:
    """首次运行生成 config.json 模板（复制内置 config.json.example）。"""
    # 指定外部配置时，启动过程不在当前目录额外生成配置文件。
    if os.environ.get("TQ_GATEWAY_CONFIG"):
        return
    target = Path("config.json")
    if target.exists():
        return
    example = resource_path("config.json.example")
    if not example.exists():
        return
    target.write_text(example.read_text(encoding="utf-8"), encoding="utf-8")


def _probe_port(host: str, port: int) -> str:
    """探测端口状态：'zaquant'（已有本程序）| 'occupied'（被其他服务占用）| 'free'。"""
    try:
        r = requests.get(f"http://{host}:{port}/api/v1/status", timeout=1.5)
        status = r.json() if r.status_code == 200 else None
        if (isinstance(status, dict) and status.get("route") == ROUTE_NAME
                and isinstance(status.get("connected"), bool)):
            return "zaquant"
        return "occupied"
    except requests.ConnectionError:
        return "free"
    except Exception:
        return "occupied"


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="ZA量化本地行情与评估服务")
    parser.add_argument("--no-browser", action="store_true", help="仅启动服务，不自动打开系统浏览器（供 Electron 壳托管）")
    parser.add_argument("--host", default=None, help="覆盖监听地址")
    parser.add_argument("--port", type=int, default=None, help="覆盖监听端口")
    args = parser.parse_args(argv)

    ensure_config()
    config = load_config()
    host = args.host or config.server.host
    port = args.port or config.server.port
    url = f"http://{host}:{port}"

    port_state = _probe_port(host, port)
    if port_state == "zaquant":
        print(f"检测到 ZA量化 服务已在 {url} 运行，直接复用。")
        if not args.no_browser:
            webbrowser.open(url)
        return
    if port_state == "occupied":
        msg = f"端口 {port} 已被其他程序占用，请关闭占用进程或修改 config.json 的 server.port。"
        print(msg, file=sys.stderr)
        if not args.no_browser:
            webbrowser.open(
                "data:text/html;charset=utf-8,"
                + quote(f"<h2>端口被占用</h2><p>{msg}</p>")
            )
        sys.exit(1)

    if not args.no_browser:
        def open_browser() -> None:
            time.sleep(1.0)
            try:
                webbrowser.open(url)
            except Exception:
                pass
        threading.Thread(target=open_browser, daemon=True).start()

    print(f"ZA量化 v{app_version()} 启动中：{url}")
    # 独立打包 exe 且非 Electron 托管时启用空闲自动退出，释放端口与内存
    auto_exit = 600 if (getattr(sys, "frozen", False) and not args.no_browser) else None
    app = create_app(config, auto_exit_idle_seconds=auto_exit)
    uvicorn.run(app, host=host, port=port, log_level=config.server.log_level, use_colors=False)


if __name__ == "__main__":
    main()
