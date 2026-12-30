"""运行时服务集合（Services）与装配——桌面接口层与 Android 移动接口层共用。"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from config import Config, load_watchlist, save_watchlist
from market.cache import QuoteCache
from market.model import EXCHANGES
from tq.client import TqClient, TqClientError
from tq.instruments import InstrumentManager, canonical_instrument, normalize_symbol
from tq.subscriber import SubscriptionManager
from api.websocket import ConnectionManager


def _normalize_offline(raw: str) -> Optional[str]:
    value = (raw or "").strip()
    if "." not in value:
        return None
    ex, _, code = value.partition(".")
    ex_u = ex.upper()
    if ex_u in EXCHANGES and code:
        return f"{ex_u}.{canonical_instrument(ex_u, code)}"
    return None


@dataclass
class Services:
    """网关运行时服务集合；HTTP / WS 只通过它访问行情核心。"""

    config: Config
    client: TqClient
    instruments: InstrumentManager
    subscriptions: SubscriptionManager
    cache: QuoteCache
    connections: ConnectionManager
    watchlist: list[str] = field(default_factory=list)
    broadcast_queue: Optional[asyncio.Queue] = None   # 延迟创建：asyncio.Queue 会绑定创建它的 loop
    loop: Optional[asyncio.AbstractEventLoop] = None
    auto_exit_idle_seconds: Optional[int] = None   # 无浏览器连接自动退出阈值（None=不启用）
    # ---- 延迟统计埋点（P0-200ms）：行情到达时刻与累计笔数，status 接口对外输出 ----
    last_quote_unix: float = 0.0    # 最近一笔行情到达时刻（Unix 秒，线程内写、接口线程读，GIL 安全）
    quote_recv_total: int = 0       # 行情到达累计笔数
    _wl_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    _preview_symbol: Optional[str] = field(default=None, repr=False)

    def on_quote_change(self, quote: object) -> None:
        """在 tqsdk 事件循环线程内被调用：只写缓存并投递到异步队列。"""
        self.last_quote_unix = time.time()
        self.quote_recv_total += 1
        self.cache.set(quote)  # type: ignore[arg-type]
        if self.loop is not None:
            if self.broadcast_queue is None:
                self.broadcast_queue = asyncio.Queue()
            self.loop.call_soon_threadsafe(self.broadcast_queue.put_nowait, quote)

    # ------------------------------------------------------------ 持久化自选与临时预览管理

    def get_watchlist(self) -> list[str]:
        with self._wl_lock:
            return list(self.watchlist)

    def _resolve_symbol(self, raw: str) -> Optional[str]:
        if self.client.connected:
            norm = normalize_symbol(self.client, raw)
            if norm:
                return norm
        return _normalize_offline(raw)

    def add_watchlist(self, symbol: str) -> dict:
        """加星号加入本地持久化自选，并立刻订阅持续维持行情。"""
        normalized = self._resolve_symbol(symbol)
        if not normalized:
            raise ValueError(f"合约代码无法解析：{symbol}")
        inst = None
        if self.client.connected and getattr(self.client, "catalog_ready", True):
            try:
                inst = self.instruments.get(normalized)
            except TqClientError:
                inst = None
            else:
                if inst is None and getattr(self.client, "catalog_complete", False):
                    raise ValueError(f"合约不存在：{normalized}")
                if inst is not None and inst.expired:
                    raise ValueError(f"合约已过期：{normalized}")
        with self._wl_lock:
            if normalized not in self.watchlist:
                self.watchlist.append(normalized)
            if self._preview_symbol == normalized:
                self._preview_symbol = None
            current = list(self.watchlist)
        save_watchlist(current)
        sub_result = self.subscriptions.subscribe([normalized])
        return {
            "symbol": normalized,
            "symbols": current,
            "instrument": inst.to_dict() if inst is not None else None,
            "subscribe": sub_result,
        }

    def remove_watchlist(self, symbol: str) -> dict:
        """取消星号：从本地持久化自选移除，并立刻退订 + 清理行情缓存，不再维持。"""
        raw = (symbol or "").strip()
        target: Optional[str] = None
        with self._wl_lock:
            for existing in self.watchlist:
                if existing == raw or existing.lower() == raw.lower():
                    target = existing
                    break
        if target is None:
            target = self._resolve_symbol(raw) or raw
        with self._wl_lock:
            self.watchlist = [s for s in self.watchlist if s != target and s.lower() != target.lower()]
            if self._preview_symbol and self._preview_symbol.lower() == target.lower():
                self._preview_symbol = None
            current = list(self.watchlist)
        save_watchlist(current)
        unsub = self.subscriptions.unsubscribe([target])
        self.cache.remove(target)
        for u in unsub.get("unsubscribed", []):
            self.cache.remove(u)
        return {
            "symbol": target,
            "symbols": current,
            "unsubscribed": unsub.get("unsubscribed", []),
        }

    def replace_watchlist(self, symbols: list[str]) -> dict:
        """整体同步自选列表：新增的订阅维持，被移除的立刻退订清理。"""
        clean: list[str] = []
        seen: set[str] = set()
        for raw in symbols or []:
            norm = self._resolve_symbol(str(raw))
            if norm and norm not in seen:
                seen.add(norm)
                clean.append(norm)
        with self._wl_lock:
            old = list(self.watchlist)
            self.watchlist = list(clean)
            preview = self._preview_symbol
            if preview in seen:
                self._preview_symbol = None
                preview = None
        save_watchlist(clean)
        old_set = set(old)
        added = [s for s in clean if s not in old_set]
        removed = [s for s in old if s not in seen and s != preview]
        if removed:
            self.subscriptions.unsubscribe(removed)
            for s in removed:
                self.cache.remove(s)
        if added:
            self.subscriptions.subscribe(added)
        return {"symbols": clean, "added": added, "removed": removed}

    def set_preview(self, symbol: Optional[str]) -> dict:
        """临时查看某只未加星合约；切走时立刻退订上一只未加星合约并清缓存。"""
        raw = (symbol or "").strip()
        normalized = self._resolve_symbol(raw) if raw else None
        stale_preview: Optional[str] = None
        is_starred = False
        with self._wl_lock:
            prev = self._preview_symbol
            if prev and prev != normalized and prev not in self.watchlist:
                stale_preview = prev
            if not normalized:
                self._preview_symbol = None
            elif normalized in self.watchlist:
                self._preview_symbol = None
                is_starred = True
            else:
                self._preview_symbol = normalized
                is_starred = False
        if stale_preview:
            self.subscriptions.unsubscribe([stale_preview])
            self.cache.remove(stale_preview)
        if not normalized:
            return {"symbol": "", "starred": False, "subscribed": [], "skipped": [], "failed": []}
        sub = self.subscriptions.subscribe([normalized])
        return {"symbol": normalized, "starred": is_starred, **sub}

    def clear_preview_if_idle(self) -> None:
        """所有前端断开后释放未加星的临时预览合约，确保后台只维持自选。"""
        if self.connections.client_count() > 0:
            return
        stale: Optional[str] = None
        with self._wl_lock:
            if self._preview_symbol and self._preview_symbol not in self.watchlist:
                stale = self._preview_symbol
                self._preview_symbol = None
        if stale:
            self.subscriptions.unsubscribe([stale])
            self.cache.remove(stale)

    def on_connected(self) -> None:
        """天勤建连/重连回调：重放挂起队列，并自动持续订阅所有本地持久化自选合约。"""
        self.subscriptions.on_connected()
        with self._wl_lock:
            targets = list(self.watchlist)
            if self._preview_symbol and self._preview_symbol not in targets:
                targets.append(self._preview_symbol)
        if targets:
            self.subscriptions.subscribe(targets)


def build_services(config: Config,
                   on_quote_change: Optional[Callable[[Any], None]] = None) -> Services:
    """装配运行时服务集合。

    on_quote_change 可注入自定义行情回调；缺省沿用 Services 自带实现。
    连接就绪回调统一挂 services.on_connected：重放挂起订阅并自动恢复持久化自选。
    """
    connections = ConnectionManager()
    cache = QuoteCache()
    client = TqClient(config.tqsdk.account, config.tqsdk.password)
    instruments = InstrumentManager(client)
    services = Services(
        config=config,
        client=client,
        instruments=instruments,
        subscriptions=SubscriptionManager(client, instruments),
        cache=cache,
        connections=connections,
        watchlist=load_watchlist(),
    )
    def on_status(status: str) -> None:
        logging.getLogger("gateway.diff").info("行情连接状态：%s", status)

    client.set_callbacks(on_quote_change=on_quote_change or services.on_quote_change,
                         on_status=on_status,
                         on_connected=services.on_connected)
    return services




async def _broadcast_loop(services: Services) -> None:
    """WS 广播泵：把行情回调线程投递进队列的快照逐个推给所有 WS 客户端。

    在 uvicorn 事件循环里作为后台任务常驻（api/http.py lifespan 启动）。
    队列惰性创建（asyncio.Queue 绑定创建它的 loop），put 端在行情线程经
    call_soon_threadsafe 投递，本协程只负责 get + 广播。
    """
    while True:
        if services.broadcast_queue is None:
            services.broadcast_queue = asyncio.Queue()
        quote = await services.broadcast_queue.get()
        await services.connections.broadcast_quote(quote)
