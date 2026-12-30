"""WebSocket 连接管理与实时行情推送（桌面端与 Android 端共用纯 Starlette 实现）。

协议（ws://127.0.0.1:8000/ws/market）：
  客户端 -> 服务端：
    {"action": "subscribe",   "symbols": ["SHFE.rb2705", ...]}
    {"action": "unsubscribe", "symbols": [...]}
    {"action": "reconnect"}
    {"action": "ping"}
  服务端 -> 客户端：
    {"type": "hello", "connected": bool, "subscribed": [...], "version": "..."}
    {"type": "subscribed", "subscribed": [...], "skipped": [...], "failed": [...]}
    {"type": "quote_snapshot", "symbol": ..., "data": {...}}
    {"type": "quote", "symbol": ..., "data": {...}, "ts": float}
    {"type": "pong"}
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Optional, TYPE_CHECKING

from starlette.websockets import WebSocket, WebSocketDisconnect

from config import app_version
from market.model import MarketQuote

if TYPE_CHECKING:
    from services import Services


def run_blocking(func, *args, **kwargs):
    """线程池执行阻塞调用（同时兼容桌面 Python 3.13 与 Android Chaquopy Python 3.8）。"""
    loop = asyncio.get_running_loop()
    return loop.run_in_executor(None, lambda: func(*args, **kwargs))


class ConnectionManager:
    """所有 WebSocket 客户端共用一条 DIFF 行情连接。"""

    def __init__(self) -> None:
        self._connections: set[WebSocket] = set()
        # 延迟创建 asyncio.Lock：Python 3.8（Android Chaquopy）在无事件循环线程的 __init__ 中
        # 直接构造 asyncio.Lock() 会抛 "There is no current event loop in thread"。
        self._lock: Optional[asyncio.Lock] = None
        self._empty_since: Optional[float] = time.monotonic()

    def _get_lock(self) -> asyncio.Lock:
        if self._lock is None:
            self._lock = asyncio.Lock()
        return self._lock

    async def connect(self, websocket: WebSocket) -> None:
        await websocket.accept()
        async with self._get_lock():
            self._connections.add(websocket)
            self._empty_since = None

    async def disconnect(self, websocket: WebSocket) -> None:
        async with self._get_lock():
            self._connections.discard(websocket)
            if not self._connections and self._empty_since is None:
                self._empty_since = time.monotonic()

    def idle_seconds(self) -> Optional[float]:
        if self._connections:
            return None
        if self._empty_since is None:
            self._empty_since = time.monotonic()
        return time.monotonic() - self._empty_since

    def client_count(self) -> int:
        return len(self._connections)

    async def broadcast_quote(self, quote: MarketQuote) -> None:
        """向所有在线客户端推送一条行情快照；发送失败的连接自动摘除。"""
        payload = {
            "type": "quote",
            "symbol": quote.symbol,
            "data": quote.to_dict(),
            "ts": time.time(),
        }
        async with self._get_lock():
            targets = list(self._connections)
        for websocket in targets:
            try:
                await websocket.send_json(payload)
            except Exception:
                await self.disconnect(websocket)


def make_ws_endpoint(services: "Services"):
    """生成纯 Starlette WebSocket 端点函数。"""

    async def ws_market(websocket: WebSocket) -> None:
        await services.connections.connect(websocket)
        get_wl = getattr(services, "get_watchlist", None)
        watchlist = get_wl() if callable(get_wl) else []
        await websocket.send_json({
            "type": "hello",
            "connected": services.client.connected,
            "subscribed": services.subscriptions.subscribed(),
            "watchlist": watchlist,
            "version": app_version(),
        })
        try:
            while True:
                raw = await websocket.receive_text()
                try:
                    message = json.loads(raw)
                except ValueError:
                    await websocket.send_json({"type": "error", "message": "无效的 JSON 消息"})
                    continue
                if not isinstance(message, dict):
                    continue
                action = str(message.get("action", "")).lower()
                symbols = [str(s) for s in (message.get("symbols") or [])]
                if action == "subscribe":
                    result = await run_blocking(services.subscriptions.subscribe, symbols)
                    await websocket.send_json({"type": "subscribed", **result})
                    # 已订阅(skipped)与新订阅(subscribed)均补发缓存快照，保证休市时段与切页秒出价格
                    for symbol in dict.fromkeys(result["subscribed"] + result.get("skipped", [])):
                        cached = services.cache.get(symbol)
                        if cached is not None:
                            await websocket.send_json({
                                "type": "quote_snapshot",
                                "symbol": symbol,
                                "data": cached.to_dict(),
                            })
                elif action == "view":
                    target = str(message.get("symbol", "") or "").strip()
                    result = await run_blocking(services.set_preview, target)
                    await websocket.send_json({"type": "viewed", **result})
                    sym = result.get("symbol")
                    if sym:
                        cached = services.cache.get(sym)
                        if cached is not None:
                            await websocket.send_json({
                                "type": "quote_snapshot",
                                "symbol": sym,
                                "data": cached.to_dict(),
                            })
                elif action == "unsubscribe":
                    result = await run_blocking(services.subscriptions.unsubscribe, symbols)
                    await websocket.send_json({"type": "unsubscribed", **result})
                elif action == "reconnect":
                    reconnect_fn = getattr(services.client, "force_reconnect", None)
                    if callable(reconnect_fn):
                        await run_blocking(reconnect_fn, "前端请求重连")
                    await websocket.send_json({"type": "reconnecting"})
                elif action == "ping":
                    await websocket.send_json({"type": "pong"})
                else:
                    await websocket.send_json({"type": "error", "message": f"未知 action：{action}"})
        except WebSocketDisconnect:
            pass
        finally:
            await services.connections.disconnect(websocket)
            clear_preview = getattr(services, "clear_preview_if_idle", None)
            if callable(clear_preview):
                await run_blocking(clear_preview)

    return ws_market
