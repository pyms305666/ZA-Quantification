"""统一 Starlette HTTP 接口回归测试（状态、认证、重连、行情字段、轻量索引）。"""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from api.http import create_app
from market.processor import to_market_quote
from tqdiff import symbol_index


async def _request(app, method: str, path: str, body: dict | None = None, query: str = ""):
    messages = []
    payload = json.dumps(body).encode("utf-8") if body is not None else b""
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            return {"type": "http.request", "body": b"", "more_body": False}
        sent = True
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(message):
        messages.append(message)

    headers = [(b"content-type", b"application/json")] if body is not None else []
    await app(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "method": method,
            "path": path,
            "raw_path": path.encode(),
            "root_path": "",
            "query_string": query.encode(),
            "headers": headers,
            "scheme": "http",
            "server": ("test", 80),
            "client": ("test", 1),
            "http_version": "1.1",
        },
        receive,
        send,
    )
    status = next(m["status"] for m in messages if m["type"] == "http.response.start")
    raw = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    return status, json.loads(raw) if raw else {}


class StatusEndpointTests(unittest.TestCase):
    def test_partial_catalog_reports_loading_until_complete(self):
        services = SimpleNamespace(
            client=SimpleNamespace(
                connected=True,
                account="",
                error=None,
                catalog_ready=True,
                catalog_complete=False,
                catalog_progress="解析 1000 条",
            ),
            subscriptions=SimpleNamespace(subscribed=lambda: []),
            cache={},
            instruments=SimpleNamespace(
                futures=lambda: ["SHFE.rb2705"],
                default_symbols=lambda: ["SHFE.rb2705"],
            ),
            last_quote_unix=0.0,
            quote_recv_total=0,
            connections=SimpleNamespace(client_count=lambda: 0),
        )
        with patch("api.http.build_services", return_value=services):
            app = create_app(SimpleNamespace())
        status, body = asyncio.run(_request(app, "GET", "/api/v1/status"))
        self.assertEqual(status, 200)
        self.assertTrue(body["catalog_ready"])
        self.assertFalse(body["catalog_complete"])
        self.assertTrue(body["catalog_loading"])
        self.assertEqual(body["defaults"], ["SHFE.rb2705"])
        self.assertTrue(body["version"])

    def test_delete_auth_clears_credentials_and_resets_client(self):
        mock_client = MagicMock()
        services = SimpleNamespace(client=mock_client)
        with patch("api.http.build_services", return_value=services):
            app = create_app(SimpleNamespace())
        with patch("api.http.clear_credentials") as mock_clear:
            status, body = asyncio.run(_request(app, "DELETE", "/api/v1/auth"))
            self.assertEqual(status, 200)
            self.assertEqual(body, {"ok": True})
            mock_clear.assert_called_once()
            mock_client.set_credentials.assert_called_once_with("", "")

    def test_reconnect_endpoint_triggers_force_reconnect(self):
        mock_client = MagicMock()
        services = SimpleNamespace(client=mock_client)
        with patch("api.http.build_services", return_value=services):
            app = create_app(SimpleNamespace())
        status, body = asyncio.run(_request(app, "POST", "/api/v1/reconnect"))
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True})
        mock_client.force_reconnect.assert_called_once()


class DiffFieldAndIndexTests(unittest.TestCase):
    def test_diff_highest_lowest_and_pre_settlement_mapping(self):
        raw = SimpleNamespace(
            datetime=1755770165123,
            last_price=3286.0,
            open=3270.0,
            highest=3310.0,
            lowest=3255.0,
            pre_settlement=3280.0,
            pre_close=3278.0,
            volume=152340,
            open_interest=1839201,
        )
        quote = to_market_quote("SHFE.rb2705", raw)
        assert quote is not None
        self.assertEqual(quote.high, 3310.0)
        self.assertEqual(quote.low, 3255.0)
        self.assertEqual(quote.pre_settlement, 3280.0)
        self.assertEqual(quote.pre_close, 3278.0)

    def test_sqlite_lazy_catalog_keeps_active_futures_and_queries_rest(self):
        with tempfile.TemporaryDirectory() as tmp:
            idx_path = Path(tmp) / "symbol_index.pkl"
            records = {
                "SHFE.rb2705": {
                    "symbol": "SHFE.rb2705", "exchange": "SHFE", "instrument_id": "rb2705",
                    "name": "螺纹钢2705", "kind": "FUTURE", "expired": False,
                    "price_tick": 1.0, "volume_multiple": 10,
                    "trading_time": {"day": [["09:00:00", "10:15:00"]], "night": [["21:00:00", "23:00:00"]]},
                },
                "SHFE.rb2501": {
                    "symbol": "SHFE.rb2501", "exchange": "SHFE", "instrument_id": "rb2501",
                    "name": "螺纹钢2501", "kind": "FUTURE", "expired": True,
                    "price_tick": 1.0, "volume_multiple": 10,
                    "trading_time": {},
                },
            }
            symbol_index.save_index(records, idx_path)
            loaded = symbol_index.load_index(idx_path, max_age=3600.0)
            self.assertIsNotNone(loaded)
            assert loaded is not None
            # 仅活跃期货常驻 dict 内存，遍历长度 = 1
            self.assertEqual(len(loaded), 1)
            self.assertIn("SHFE.rb2705", loaded)
            self.assertEqual(loaded["SHFE.rb2705"]["trading_time"]["night"], [["21:00:00", "23:00:00"]])
            # 过期合约按需走 SQLite O(1) 点查依然可命中
            self.assertIn("SHFE.rb2501", loaded)
            self.assertTrue(loaded.get("SHFE.rb2501")["expired"])

    def test_parse_ins_query_item_normalizes_ns_and_pinyin(self):
        from tqdiff.client import parse_ins_query_item, FUTURE_SYMBOL_RE
        raw = {
            "instrument_id": "CZCE.SH701",
            "ins_id": "SH701",
            "exchange_id": "CZCE",
            "instrument_name": "烧碱701",
            "instrument_name_wh": "烧碱701",
            "py_wh": "sj,shaojian",
            "english_name": "sj,shaojian",
            "class": "FUTURE",
            "price_tick": 1.0,
            "volume_multiple": 30,
            "expired": False,
            "expire_datetime": 1_800_000_000_000_000_000,  # 纳秒
            "product_id": "SH",
            "categories": [{"name": "化工"}],
            "trading_time": {"day": [["09:00:00", "10:15:00"]], "night": [["21:00:00", "23:00:00"]]},
        }
        rec = parse_ins_query_item(raw)
        self.assertIsNotNone(rec)
        assert rec is not None
        self.assertEqual(rec["symbol"], "CZCE.SH701")
        self.assertEqual(rec["instrument_id"], "SH701")
        self.assertEqual(rec["py_wh"], "sj,shaojian")
        self.assertEqual(rec["category"], "化工")
        self.assertAlmostEqual(rec["expire_datetime"], 1_800_000_000.0, places=2)
        self.assertTrue(FUTURE_SYMBOL_RE.match("CZCE.SH701"))
        self.assertTrue(FUTURE_SYMBOL_RE.match("CFFEX.IF2703"))


class WatchlistPersistenceAndLifecycleTests(unittest.TestCase):
    """验证自选持久化与生命周期：加星持久化维持、取消自选立刻退订清缓存、未加星预览切走释放。"""

    def setUp(self):
        import os
        self._tmp = tempfile.TemporaryDirectory()
        self._old_env = os.environ.get("TQ_GATEWAY_WATCHLIST")
        os.environ["TQ_GATEWAY_WATCHLIST"] = str(Path(self._tmp.name) / "watchlist.json")

    def tearDown(self):
        import os
        if self._old_env is None:
            os.environ.pop("TQ_GATEWAY_WATCHLIST", None)
        else:
            os.environ["TQ_GATEWAY_WATCHLIST"] = self._old_env
        self._tmp.cleanup()

    def _build_services(self):
        from config import Config, load_watchlist
        from market.cache import QuoteCache
        from market.model import MarketQuote
        from services import Services
        from tq.instruments import InstrumentManager
        from tq.subscriber import SubscriptionManager
        from api.websocket import ConnectionManager
        from tests.test_tq import FakeClient

        client = FakeClient()
        instruments = InstrumentManager(client)
        subscriptions = SubscriptionManager(client, instruments)
        cache = QuoteCache()
        svc = Services(
            config=Config(),
            client=client,
            instruments=instruments,
            subscriptions=subscriptions,
            cache=cache,
            connections=ConnectionManager(),
            watchlist=load_watchlist(),
        )
        return svc, client, MarketQuote

    def test_star_persists_and_unstar_stops_maintaining(self):
        from config import load_watchlist

        svc, client, MarketQuote = self._build_services()
        app = create_app(svc.config, services=svc)

        # 初始无自选
        code, body = asyncio.run(_request(app, "GET", "/api/v1/watchlist"))
        self.assertEqual(code, 200)
        self.assertEqual(body["symbols"], [])

        # 加星加入自选 -> 写盘 + 订阅维持
        code, body = asyncio.run(_request(app, "POST", "/api/v1/watchlist", {"symbol": "rb2610"}))
        self.assertEqual(code, 200)
        self.assertEqual(body["symbol"], "SHFE.rb2610")
        self.assertEqual(load_watchlist(), ["SHFE.rb2610"])
        self.assertIn("SHFE.rb2610", svc.subscriptions.subscribed())
        self.assertIn("SHFE.rb2610", client.subscribed)

        # 写入缓存行情，随后取消自选 -> 从盘删除 + 退订 + 清缓存
        svc.cache.set(MarketQuote(
            symbol="SHFE.rb2610", exchange="SHFE", instrument_id="rb2610",
            timestamp=1_780_000_000_000, last=3300.0, open=3290.0, high=3310.0,
            low=3285.0, pre_close=3295.0, volume=100, open_interest=1000,
        ))
        self.assertIsNotNone(svc.cache.get("SHFE.rb2610"))

        code, body = asyncio.run(_request(app, "DELETE", "/api/v1/watchlist/SHFE.rb2610"))
        self.assertEqual(code, 200)
        self.assertEqual(body["symbols"], [])
        self.assertEqual(load_watchlist(), [])
        self.assertEqual(svc.subscriptions.subscribed(), [])
        self.assertNotIn("SHFE.rb2610", client.subscribed)
        self.assertIsNone(svc.cache.get("SHFE.rb2610"))

    def test_unstarred_preview_released_when_switching_away(self):
        svc, client, MarketQuote = self._build_services()
        # 先加星 rb2610
        svc.add_watchlist("SHFE.rb2610")
        # 临时预览未加星的 m2609
        svc.set_preview("DCE.m2609")
        svc.cache.set(MarketQuote(
            symbol="DCE.m2609", exchange="DCE", instrument_id="m2609",
            timestamp=1_780_000_000_000, last=3050.0, open=3040.0, high=3060.0,
            low=3035.0, pre_close=3045.0, volume=100, open_interest=1000,
        ))
        self.assertIn("DCE.m2609", svc.subscriptions.subscribed())

        # 切回已自选合约 -> 未加星的 m2609 立即退订并清缓存，不再维持
        svc.set_preview("SHFE.rb2610")
        self.assertNotIn("DCE.m2609", svc.subscriptions.subscribed())
        self.assertIsNone(svc.cache.get("DCE.m2609"))
        self.assertIn("SHFE.rb2610", svc.subscriptions.subscribed())

    def test_on_connected_restores_persisted_watchlist(self):
        from config import save_watchlist
        save_watchlist(["SHFE.rb2610", "DCE.m2609"])
        svc, client, _ = self._build_services()
        self.assertEqual(svc.subscriptions.subscribed(), [])
        svc.on_connected()
        self.assertEqual(svc.subscriptions.subscribed(), ["DCE.m2609", "SHFE.rb2610"])


if __name__ == "__main__":
    unittest.main()
