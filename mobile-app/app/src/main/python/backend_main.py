"""Android 入口：由 BackendService.onCreate() 显式调用 start()，幂等启动单实例后端线程。"""

import asyncio
import os
import sys
import threading
import traceback
from pathlib import Path

BASE = Path(__file__).parent
_started = threading.Event()
_last_error = ""


def last_error() -> str:
    """供 Java 启动页轮询读取后端致命错误，避免失败时无提示干等超时。"""
    return _last_error


def files_dir() -> str:
    """App 私有可写目录（凭据与缓存索引均存放在此）。"""
    try:
        from java import jclass  # type: ignore[import-not-found]
        value = jclass("java.lang.System").getProperty("za.filesdir")
    except Exception:
        value = None
    value = value or os.environ.get("TQ_MOBILE_FILES_DIR")
    return value or "."


def _run_server() -> None:
    global _last_error
    try:
        # Python 3.8（Chaquopy）工作线程默认没有绑定事件循环，先绑定一份兜底
        asyncio.set_event_loop(asyncio.new_event_loop())
        data = Path(files_dir())
        data.mkdir(parents=True, exist_ok=True)
        os.chdir(data)
        os.environ.setdefault("TQ_MOBILE_FILES_DIR", str(data))
        if str(BASE) not in sys.path:
            sys.path.insert(0, str(BASE))
        import mobile_api
        mobile_api.run_mobile_server("127.0.0.1", 8000, static_dir=BASE / "static")
    except SystemExit as exc:
        # uvicorn 监听失败会退出后台线程。把端口冲突反馈到启动页，避免仅显示超时。
        _last_error = f"本地服务未能启动（退出码 {exc.code}），请检查端口 8000 是否已被占用。"
    except Exception as exc:
        _last_error = f"{type(exc).__name__}: {exc}"
        print("backend start error:", _last_error, flush=True)
        traceback.print_exc()


def start() -> None:
    """幂等启动后端线程（供 BackendService.onCreate 调用）。"""
    if _started.is_set():
        return
    _started.set()
    threading.Thread(target=_run_server, name="mobile-uvicorn", daemon=True).start()
