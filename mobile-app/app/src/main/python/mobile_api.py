"""Android 端薄入口层：完全复用 api/http.py 的统一 Starlette 后端，零路由重复。"""

from __future__ import annotations

from pathlib import Path
from typing import Optional

from starlette.applications import Starlette

from api.http import KLINE_PERIODS, ROUTE_NAME, create_app
from config import Config, load_config
from services import Services, build_services

_ACTIVE_HUB: Optional["MobileHub"] = None


class MobileHub:
    """移动版运行时句柄（包装统一 Services，兼容既有测试与 Java 侧网络切换回调）。"""

    def __init__(self, config: Config, static_dir: Optional[Path] = None) -> None:
        self.config = config
        self.static_dir = static_dir
        self.route = ROUTE_NAME
        self.services: Services = build_services(config)
        self.client = self.services.client
        self.instruments = self.services.instruments
        self.subscriptions = self.services.subscriptions
        self.cache = self.services.cache

    def force_reconnect(self, reason: str = "网络切换") -> None:
        fn = getattr(self.client, "force_reconnect", None)
        if callable(fn):
            fn(reason)


def create_mobile_app(hub: MobileHub) -> Starlette:
    """复用统一 Starlette 应用构建移动版 ASGI 实例。"""
    return create_app(
        hub.config,
        auto_exit_idle_seconds=None,
        static_dir=hub.static_dir,
        services=hub.services,
    )


def force_reconnect(reason: str = "网络切换") -> bool:
    """供 Android Java 侧在 Wi-Fi/5G 切换时触发 DIFF 秒级重连。"""
    if _ACTIVE_HUB is None:
        return False
    _ACTIVE_HUB.force_reconnect(reason)
    return True


def run_mobile_server(
    host: str = "127.0.0.1",
    port: int = 8000,
    static_dir: Optional[Path] = None,
) -> None:
    """Android 入口：加载配置 → 创建统一后端 → 启动 uvicorn（阻塞）。"""
    global _ACTIVE_HUB
    import uvicorn

    config = load_config()
    hub = MobileHub(config, static_dir)
    _ACTIVE_HUB = hub
    app = create_mobile_app(hub)
    uvicorn.run(app, host=host, port=port, log_level="warning", access_log=False)
