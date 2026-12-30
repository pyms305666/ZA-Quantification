"""统一纯 Starlette HTTP + WebSocket 网关（桌面端与 Android 端共用一套后端实现）。

不再依赖 FastAPI / Pydantic，双端共享全部路由、并发多周期拉取、异常映射与 WS 广播逻辑。
"""

from __future__ import annotations

import asyncio
import logging
import os
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Optional

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route, WebSocketRoute
from starlette.staticfiles import StaticFiles

from config import Config, app_version, clear_credentials, save_credentials
from market.decision_profiles import parse_request, profile_catalog, requests_for
from market.evaluator import evaluate
from services import Services, _broadcast_loop, build_services
from tq.client import TqClientError
from tq.instruments import normalize_symbol
from .websocket import make_ws_endpoint, run_blocking

KLINE_PERIODS = {
    60: "1分钟",
    300: "5分钟",
    900: "15分钟",
    1800: "30分钟",
    3600: "60分钟",
    86400: "日线",
}
DECISION_PERIODS = (86400, 3600, 900, 300)
ROUTE_NAME = "C 直连版"


def _json(data: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(data, status_code=status)


def mask_account(account: str) -> str:
    """账号脱敏（189****36）：任何接口绝不回传完整账号或密码。"""
    return account[:3] + "****" + account[-2:] if len(account) > 6 else "****"


def create_app(
    config: Config,
    auto_exit_idle_seconds: Optional[int] = None,
    static_dir: Optional[Path] = None,
    services: Optional[Services] = None,
) -> Starlette:
    """创建统一 Starlette 应用（桌面 Web / Electron / Android 共用）。"""
    svc = services if services is not None else build_services(config)
    svc.auto_exit_idle_seconds = auto_exit_idle_seconds
    resolved_static = static_dir if static_dir is not None else (Path(__file__).resolve().parent.parent / "static")

    def _connected_error() -> Optional[JSONResponse]:
        if not svc.client.connected:
            return _json({"detail": "天勤未连接"}, 503)
        if not getattr(svc.client, "ready", True):
            return _json({"detail": "天勤连接初始化中，请稍候重试"}, 503)
        return None

    async def index(request: Request):
        index_file = resolved_static / "index.html"
        if index_file.exists():
            return FileResponse(index_file, headers={"Cache-Control": "no-cache"})
        return _json({
            "name": "ZA量化行情网关",
            "version": app_version(),
            "endpoints": [
                "/api/v1/status",
                "/api/v1/auth",
                "/api/v1/reconnect",
                "/api/v1/instruments",
                "/api/v1/watchlist",
                "/api/v1/quote/{symbol}",
                "/api/v1/kline/{symbol}",
                "/api/v1/decision/{symbol}",
                "/api/v1/decision-profiles",
                "/api/v1/subscriptions",
                "/ws/market",
            ],
        })

    async def get_auth(request: Request) -> JSONResponse:
        configured = svc.client.credentials_configured
        account = svc.client.account
        return _json({
            "configured": configured,
            "account": mask_account(account) if configured and account else "",
        })

    async def set_auth(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception:
            return _json({"detail": "请求体必须是 JSON"}, 422)
        if not isinstance(body, dict):
            return _json({"detail": "请求体必须是 JSON 对象"}, 422)
        account = str(body.get("account", "")).strip()
        password = str(body.get("password", ""))
        if not account or not password:
            return _json({"detail": "账号与密码不能为空"}, 422)
        save_credentials(account, password)
        svc.client.set_credentials(account, password)
        return _json({"ok": True, "account": mask_account(account), "route": ROUTE_NAME})

    async def delete_auth(request: Request) -> JSONResponse:
        clear_credentials()
        svc.client.set_credentials("", "")
        return _json({"ok": True})

    async def reconnect(request: Request) -> JSONResponse:
        fn = getattr(svc.client, "force_reconnect", None)
        if callable(fn):
            await run_blocking(fn, "主动重连")
            return _json({"ok": True})
        return _json({"ok": False, "detail": "当前客户端不支持主动重连"}, 501)

    async def status(request: Request) -> JSONResponse:
        futures_count = None
        defaults: list[str] = []
        catalog_ready = getattr(svc.client, "catalog_ready", True)
        catalog_complete = getattr(svc.client, "catalog_complete", catalog_ready)
        if svc.client.connected and catalog_ready:
            try:
                futures_count = len(await run_blocking(svc.instruments.futures))
                default_fn = getattr(svc.instruments, "default_symbols", None)
                if callable(default_fn):
                    defaults = await run_blocking(default_fn)
            except Exception:
                pass
        get_wl = getattr(svc, "get_watchlist", None)
        watchlist = get_wl() if callable(get_wl) else []
        return _json({
            "version": app_version(),
            "connected": svc.client.connected,
            "account": mask_account(svc.client.account) if svc.client.account else "",
            "error": svc.client.error,
            "subscribed": svc.subscriptions.subscribed() if svc.subscriptions is not None else [],
            "watchlist": watchlist,
            "quote_count": len(svc.cache),
            "futures_count": futures_count,
            "defaults": defaults,
            "catalog_ready": catalog_ready,
            "catalog_complete": catalog_complete,
            "catalog_loading": svc.client.connected and not catalog_complete,
            "catalog_progress": getattr(svc.client, "catalog_progress", None),
            "last_quote_unix": svc.last_quote_unix,
            "quote_recv_total": svc.quote_recv_total,
            "ws_clients": svc.connections.client_count() if svc.connections is not None else 0,
            "route": ROUTE_NAME,
        })

    async def instruments(request: Request) -> JSONResponse:
        err = _connected_error()
        if err:
            return err
        exchange = request.query_params.get("exchange", "").upper()
        keyword = request.query_params.get("keyword", "")
        refresh = request.query_params.get("refresh", "").lower() in ("1", "true", "yes")
        try:
            limit = max(0, min(2000, int(request.query_params.get("limit", "0") or "0")))
        except ValueError:
            limit = 0
        try:
            items = await run_blocking(
                svc.instruments.list,
                exchange=exchange,
                keyword=keyword,
                refresh=refresh,
                limit=limit,
            )
        except TqClientError as error:
            return _json({"detail": str(error)}, 503)
        return _json({"total": len(items), "exchange": exchange, "keyword": keyword, "items": items})

    async def watchlist_get(request: Request) -> JSONResponse:
        symbols = svc.get_watchlist()
        items: list[dict] = []
        for sym in symbols:
            inst_dict = None
            if svc.client.connected and getattr(svc.client, "catalog_ready", False):
                try:
                    inst = await run_blocking(svc.instruments.get, sym)
                    if inst is not None:
                        inst_dict = inst.to_dict()
                except Exception:
                    inst_dict = None
            cached = svc.cache.get(sym)
            items.append({
                "symbol": sym,
                "instrument": inst_dict,
                "quote": cached.to_dict() if cached is not None else None,
            })
        return _json({"symbols": symbols, "items": items})

    async def watchlist_add(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception:
            return _json({"detail": "请求体必须是 JSON"}, 422)
        if not isinstance(body, dict):
            return _json({"detail": "请求体必须是 JSON 对象"}, 422)
        symbol = str(body.get("symbol", "")).strip()
        if not symbol:
            return _json({"detail": "symbol 不能为空"}, 422)
        try:
            result = await run_blocking(svc.add_watchlist, symbol)
        except ValueError as error:
            return _json({"detail": str(error)}, 422)
        except TqClientError as error:
            return _json({"detail": str(error)}, 503)
        return _json({"ok": True, **result})

    async def watchlist_replace(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception:
            return _json({"detail": "请求体必须是 JSON"}, 422)
        if not isinstance(body, dict) or not isinstance(body.get("symbols"), list):
            return _json({"detail": "symbols 必须是数组"}, 422)
        result = await run_blocking(svc.replace_watchlist, [str(s) for s in body["symbols"]])
        return _json({"ok": True, **result})

    async def watchlist_delete(request: Request) -> JSONResponse:
        symbol = request.path_params["symbol"]
        result = await run_blocking(svc.remove_watchlist, symbol)
        return _json({"ok": True, **result})

    async def instruments_by_exchange(request: Request) -> JSONResponse:
        err = _connected_error()
        if err:
            return err
        exchange = request.path_params["exchange"].upper()
        try:
            items = await run_blocking(svc.instruments.list, exchange=exchange, limit=0)
        except TqClientError as error:
            return _json({"detail": str(error)}, 503)
        return _json({"total": len(items), "exchange": exchange, "items": items})

    async def options(request: Request) -> JSONResponse:
        err = _connected_error()
        if err:
            return err
        underlying = request.path_params["underlying"]
        try:
            symbols = await run_blocking(svc.instruments.options, underlying)
        except TqClientError as error:
            return _json({"detail": str(error)}, 422)
        return _json({"underlying": underlying, "total": len(symbols), "symbols": symbols})

    async def quote(request: Request) -> JSONResponse:
        err = _connected_error()
        if err:
            return err
        symbol = request.path_params["symbol"]
        normalized = await run_blocking(normalize_symbol, svc.client, symbol)
        if normalized is None:
            return _json({"detail": f"合约代码无法解析：{symbol}"}, 422)
        cached = svc.cache.get(normalized)
        if cached is not None:
            return _json({"symbol": normalized, "data": cached.to_dict(), "pending": False})
        result = await run_blocking(svc.subscriptions.subscribe, [normalized])
        if result["failed"]:
            return _json({"detail": result["failed"][0]["reason"]}, 422)
        return _json({"symbol": normalized, "data": None, "pending": True, "message": "已订阅，等待首笔行情"})

    async def kline(request: Request) -> JSONResponse:
        err = _connected_error()
        if err:
            return err
        symbol = request.path_params["symbol"]
        try:
            period = int(request.query_params.get("period", "300"))
            count = int(request.query_params.get("count", "200"))
        except ValueError:
            return _json({"detail": "period/count 参数不合法"}, 422)
        if period not in KLINE_PERIODS:
            return _json({"detail": f"不支持的周期：{period}，可选 {sorted(KLINE_PERIODS)}"}, 422)
        normalized = await run_blocking(normalize_symbol, svc.client, symbol)
        if normalized is None:
            return _json({"detail": f"合约代码无法解析：{symbol}"}, 422)
        try:
            bars = await run_blocking(
                svc.client.run_command, "get_kline", normalized, period, max(30, min(1000, count)), timeout=30.0
            )
        except TqClientError as error:
            return _json({"detail": str(error)}, 503)
        return _json({
            "symbol": normalized,
            "period": period,
            "unit": KLINE_PERIODS[period],
            "count": len(bars),
            "bars": bars,
        })

    async def decision(request: Request) -> JSONResponse:
        symbol = request.path_params["symbol"]
        try:
            mode, risk = parse_request(request.query_params, svc.config.risk)
        except ValueError as error:
            return _json({"detail": str(error)}, 422)
        err = _connected_error()
        if err:
            return err
        normalized = await run_blocking(normalize_symbol, svc.client, symbol)
        if normalized is None:
            return _json({"detail": f"合约代码无法解析：{symbol}"}, 422)
        try:
            instrument = await run_blocking(svc.instruments.get, normalized)
        except TqClientError as error:
            return _json({"detail": str(error)}, 503)
        if instrument is None:
            if not getattr(svc.client, "catalog_ready", True):
                return _json({"detail": "合约目录后台下载中，请稍候重试"}, 503)
            return _json({"detail": f"合约不存在：{normalized}"}, 422)
        cached = svc.cache.get(normalized)
        if cached is None:
            return _json({"symbol": normalized, "pending": True, "message": "尚未收到该合约行情，请稍候"})
        period_spec = requests_for(mode)
        periods = list(period_spec.keys())
        try:
            # 多周期 K 线并发拉取（替代原串行 for 循环，切合约评估提速 2~3 倍）
            bars_list = await asyncio.gather(*(
                run_blocking(svc.client.run_command, "get_kline", normalized, p, period_spec[p], timeout=30.0)
                for p in periods
            ))
        except TqClientError as error:
            return _json({"detail": str(error)}, 503)
        klines = {p: bars for p, bars in zip(periods, bars_list)}
        cached = svc.cache.get(normalized) or cached
        result = await run_blocking(evaluate, instrument, cached.to_dict(), klines, risk, mode)
        return _json({"symbol": normalized, **result})

    async def decision_profiles(request: Request) -> JSONResponse:
        return _json(profile_catalog(svc.config.risk))

    async def subscriptions_get(request: Request) -> JSONResponse:
        return _json({"symbols": svc.subscriptions.subscribed()})

    async def subscriptions_post(request: Request) -> JSONResponse:
        err = _connected_error()
        if err:
            return err
        try:
            body = await request.json()
        except Exception:
            return _json({"detail": "请求体必须是 JSON"}, 422)
        symbols = body.get("symbols") or []
        if not symbols:
            return _json({"detail": "symbols 不能为空"}, 400)
        return _json(await run_blocking(svc.subscriptions.subscribe, [str(s) for s in symbols]))

    async def subscriptions_delete(request: Request) -> JSONResponse:
        symbol = request.path_params["symbol"]
        result = await run_blocking(svc.subscriptions.unsubscribe, [symbol])
        return _json({"symbol": symbol, **result})

    routes = [
        Route("/", index, methods=["GET"]),
        Route("/api/v1/auth", get_auth, methods=["GET"]),
        Route("/api/v1/auth", set_auth, methods=["POST"]),
        Route("/api/v1/auth", delete_auth, methods=["DELETE"]),
        Route("/api/v1/reconnect", reconnect, methods=["POST"]),
        Route("/api/v1/status", status, methods=["GET"]),
        Route("/api/v1/instruments", instruments, methods=["GET"]),
        Route("/api/v1/instruments/{exchange}", instruments_by_exchange, methods=["GET"]),
        Route("/api/v1/watchlist", watchlist_get, methods=["GET"]),
        Route("/api/v1/watchlist", watchlist_add, methods=["POST"]),
        Route("/api/v1/watchlist", watchlist_replace, methods=["PUT"]),
        Route("/api/v1/watchlist/{symbol:path}", watchlist_delete, methods=["DELETE"]),
        Route("/api/v1/options/{underlying:path}", options, methods=["GET"]),
        Route("/api/v1/quote/{symbol:path}", quote, methods=["GET"]),
        Route("/api/v1/kline/{symbol:path}", kline, methods=["GET"]),
        Route("/api/v1/decision/{symbol:path}", decision, methods=["GET"]),
        Route("/api/v1/decision-profiles", decision_profiles, methods=["GET"]),
        Route("/api/v1/subscriptions", subscriptions_get, methods=["GET"]),
        Route("/api/v1/subscriptions", subscriptions_post, methods=["POST"]),
        Route("/api/v1/subscriptions/{symbol:path}", subscriptions_delete, methods=["DELETE"]),
        WebSocketRoute("/ws/market", make_ws_endpoint(svc)),
    ]

    app = Starlette(routes=routes, lifespan=_lifespan(svc))
    app.state.services = svc
    if resolved_static.is_dir():
        app.mount("/static", StaticFiles(directory=str(resolved_static)), name="static")
    return app


def _lifespan(services: Services):
    """应用生命周期：启动行情广播泵与 DIFF 线程，可选挂载空闲自动退出保险丝。"""
    @asynccontextmanager
    async def lifespan(app: Starlette):
        services.loop = asyncio.get_running_loop()
        broadcast_task = asyncio.create_task(_broadcast_loop(services))
        services.client.start()
        idle_watchdog = None
        threshold = services.auto_exit_idle_seconds
        if threshold:
            async def _idle_watchdog():
                while True:
                    await asyncio.sleep(10)
                    idle = services.connections.idle_seconds()
                    if idle is not None and idle >= threshold:
                        logging.getLogger("gateway").info(
                            "无浏览器连接超过 %s 秒，自动退出以释放端口与内存", threshold
                        )
                        os._exit(0)

            idle_watchdog = asyncio.create_task(_idle_watchdog())
        try:
            yield
        finally:
            broadcast_task.cancel()
            with suppress(asyncio.CancelledError):
                await broadcast_task
            if idle_watchdog is not None:
                idle_watchdog.cancel()
            services.client.close()

    return lifespan
