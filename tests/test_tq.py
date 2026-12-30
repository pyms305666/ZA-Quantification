"""tq 层测试：动态订阅幂等、合约归一化（用假 TqClient，不依赖网络）。"""

from __future__ import annotations

import unittest

from tq.client import SymbolNotFoundError, TqClientError
from tq.instruments import InstrumentManager, normalize_symbol
from tq.subscriber import SubscriptionManager

VALID_LOWER = {"shfe.rb2610", "dce.m2609", "czce.sr609", "cffex.if2609"}
CATALOG = sorted(["SHFE.rb2610", "DCE.m2609", "CZCE.SR609", "CFFEX.IF2609"])


class FakeClient:
    """模拟 TqClient 的命令接口。"""

    connected = True
    catalog_ready = True
    catalog_complete = True

    def __init__(self) -> None:
        self.commands: list[tuple[str, tuple]] = []
        self.queued_subscriptions: list[str] = []
        self.subscribed: set[str] = set()

    def queue_subscription(self, symbol: str) -> None:
        self.queued_subscriptions.append(symbol)
        self.subscribed.add(symbol)

    def run_command(self, command: str, *args: object, timeout: float = 8.0) -> object:
        self.commands.append((command, args))
        if command == "get_instrument":
            key = str(args[0]).lower()
            if key not in VALID_LOWER:
                # 与生产一致：目录就绪但查无此合约 → SymbolNotFoundError（区别于目录未就绪）
                raise SymbolNotFoundError(f"合约不存在：{key}")
            exchange, _, instrument = key.partition(".")
            return {
                "symbol": f"{exchange.upper()}.{instrument}", "exchange": exchange.upper(),
                "instrument_id": instrument, "name": "测试品种", "kind": "FUTURE",
                "expired": False, "price_tick": 1.0, "volume_multiple": 10,
            }
        if command == "get_instruments_info":
            # 批量查询：对每个 symbol 返回与 get_instrument 一致的记录
            symbols = list(args[0])
            return {s: self.run_command("get_instrument", s) for s in symbols}
        if command == "subscribe":
            self.subscribed.add(str(args[0]))
            return str(args[0])
        if command == "unsubscribe":
            self.subscribed.discard(str(args[0]))
            return None
        if command == "query_instruments":
            return CATALOG
        raise TqClientError(f"未知命令：{command}")


class NormalizeSymbolTests(unittest.TestCase):
    def test_prefixed_symbol_passthrough(self):
        self.assertEqual(normalize_symbol(FakeClient(), "SHFE.rb2610"), "SHFE.rb2610")

    def test_bare_code_discovers_exchange(self):
        client = FakeClient()
        self.assertEqual(normalize_symbol(client, "m2609"), "DCE.m2609")
        # 郑商所/中金所合约代码规范为大写
        self.assertEqual(normalize_symbol(client, "SR609"), "CZCE.SR609")
        self.assertEqual(normalize_symbol(client, "IF2609"), "CFFEX.IF2609")

    def test_invalid_symbol(self):
        self.assertIsNone(normalize_symbol(FakeClient(), "XX9999"))

    def test_empty(self):
        self.assertIsNone(normalize_symbol(FakeClient(), ""))


class InstrumentManagerTests(unittest.TestCase):
    def test_list_and_get(self):
        client = FakeClient()
        manager = InstrumentManager(client)
        self.assertEqual(manager.futures(), CATALOG)
        item = manager.get("SHFE.rb2610")
        self.assertIsNotNone(item)
        assert item is not None
        self.assertEqual(item.symbol, "SHFE.rb2610")
        self.assertEqual(item.name, "测试品种")
        records = manager.list(exchange="SHFE")
        self.assertEqual([r["symbol"] for r in records], ["SHFE.rb2610"])

    def test_keyword_matches_name_not_just_code(self):
        """缺陷 E：中文关键字（如"测试"）应能匹配到名称，而非只匹配代码。

        此前预过滤只按 symbol.lower() 截断候选，名称含"测试"但代码里没有的
        合约会被提前丢弃，后置名称匹配永远收不到。改为关键字搜索时不预过滤。
        """
        client = FakeClient()
        manager = InstrumentManager(client)
        # "测试品种" 是 FakeClient.get_instrument 返回的 name；代码里没有"测试"
        results = manager.list(keyword="测试")
        self.assertTrue(len(results) > 0)
        self.assertEqual(results[0]["name"], "测试品种")

    def test_futures_cache_rebuilds_when_catalog_turns_complete(self):
        """v1.1.3 桌面验收缺陷：内置目录阶段的首查会把 _futures 永久钉死。

        /status 每次轮询都调 futures()，首查发生在目录未就绪时（内置兜底 156 条），
        完整目录下载完成后缓存却不更新——桌面端 total 一直 156、搜索漏全量。
        修复：缓存记录建立时的完整性，目录转为完整后的首次访问自动重查一次。
        """
        client = FakeClient()
        client.catalog_complete = False   # 实例属性遮蔽类属性：模拟内置兜底阶段
        manager = InstrumentManager(client)
        partial = CATALOG[:2]
        original_run = client.run_command

        def scripted_run(command, *args, **kwargs):
            if command == "query_instruments":
                client.commands.append((command, args))   # 拦截层自己记账
                return partial if not client.catalog_complete else CATALOG
            return original_run(command, *args, **kwargs)

        client.run_command = scripted_run   # type: ignore[assignment]
        # 目录未就绪阶段首查 → 缓存内置部分
        self.assertEqual(manager.futures(), partial)
        # 目录转完整后的下一次访问 → 自动重查，拿到完整目录
        client.catalog_complete = True
        self.assertEqual(manager.futures(), CATALOG)
        # 完整态下的后续访问缓存命中，不再重复查询
        calls = [c for c in client.commands if c[0] == "query_instruments"]
        self.assertEqual(len(calls), 2)

    def test_futures_cache_does_not_refresh_while_incomplete(self):
        # 完整性未变化时不重查：内置阶段的轮询不该每拍都打 query_instruments
        client = FakeClient()
        client.catalog_complete = False
        manager = InstrumentManager(client)
        manager.futures()
        manager.futures()
        manager.futures()
        calls = [c for c in client.commands if c[0] == "query_instruments"]
        self.assertEqual(len(calls), 1)


class SubscriptionManagerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = FakeClient()
        self.manager = SubscriptionManager(self.client, InstrumentManager(self.client))

    def test_subscribe_is_idempotent(self):
        first = self.manager.subscribe(["SHFE.rb2610", "rb2610"])
        self.assertEqual(first["subscribed"], ["SHFE.rb2610"])
        self.assertEqual(first["skipped"], [])  # 同一次请求内的重复被静默去重
        self.assertEqual(first["failed"], [])
        second = self.manager.subscribe(["SHFE.rb2610", "SHFE.rb2610"])
        self.assertEqual(second["subscribed"], [])
        self.assertEqual(second["skipped"], ["SHFE.rb2610"])
        self.assertEqual(self.manager.subscribed(), ["SHFE.rb2610"])

    def test_subscribe_invalid_symbol_reports_failure(self):
        result = self.manager.subscribe(["SHFE.xx9999"])
        self.assertEqual(result["subscribed"], [])
        self.assertEqual(len(result["failed"]), 1)
        self.assertIn("合约不存在", result["failed"][0]["reason"])

    def test_subscribe_skips_catalog_lookup_until_catalog_is_searchable(self):
        self.client.catalog_ready = False
        self.client.catalog_complete = False
        result = self.manager.subscribe(["SHFE.au2612"])
        self.assertEqual(result["subscribed"], ["SHFE.au2612"])
        self.assertEqual(result["failed"], [])
        self.assertEqual(self.client.commands, [])
        self.assertEqual(self.client.queued_subscriptions, ["SHFE.au2612"])

    def test_unsubscribe(self):
        self.manager.subscribe(["DCE.m2609"])
        result = self.manager.unsubscribe(["DCE.m2609"])
        self.assertEqual(result["unsubscribed"], ["DCE.m2609"])
        self.assertEqual(self.manager.subscribed(), [])

    def test_subscribed_list_is_sorted_unique(self):
        self.manager.subscribe(["CZCE.SR609", "SHFE.rb2610"])
        self.assertEqual(self.manager.subscribed(), ["CZCE.SR609", "SHFE.rb2610"])

    def test_disconnected_fails_fast(self):
        client = FakeClient()
        client.connected = False
        manager = SubscriptionManager(client, InstrumentManager(client))
        result = manager.subscribe(["SHFE.rb2610"])
        self.assertEqual(result["subscribed"], [])
        # 缺陷 A：未连接时记入 pending（连接就绪后自动重放），reason 文案随之更新
        self.assertEqual(result["failed"], [{"symbol": "SHFE.rb2610", "reason": "天勤未连接，已挂起待重连"}])

    def test_pending_replayed_on_connected(self):
        """缺陷 A：未连接时挂起的订阅，连接就绪后 on_connected 自动重放。"""
        client = FakeClient()
        client.connected = False
        manager = SubscriptionManager(client, InstrumentManager(client))
        # 未连接时订阅——挂起，不应出现在订阅表
        manager.subscribe(["SHFE.rb2610"])
        self.assertEqual(manager.subscribed(), [])
        # 模拟连接就绪
        client.connected = True
        manager.on_connected()
        # pending 被重放，合约进入订阅表
        self.assertEqual(manager.subscribed(), ["SHFE.rb2610"])

    def test_reconnect_replays_existing_subscriptions(self):
        """缺陷 F：重连后 on_connected 重放当前订阅表中的合约。

        模拟"已订阅 → 掉线 → 重连"：重连后 pending 为空，但订阅表仍记录
        之前的合约，on_connected 应确保它们仍被订阅（服务器侧状态已丢）。
        这里验证 on_connected 不会清空已有订阅表（重放幂等）。
        """
        client = FakeClient()
        manager = SubscriptionManager(client, InstrumentManager(client))
        manager.subscribe(["SHFE.rb2610", "DCE.m2609"])
        self.assertEqual(manager.subscribed(), ["DCE.m2609", "SHFE.rb2610"])
        # 重连：on_connected 对已订阅合约幂等，不重复报错
        manager.on_connected()
        self.assertEqual(manager.subscribed(), ["DCE.m2609", "SHFE.rb2610"])


class LiveSearchTests(unittest.TestCase):
    """验证天勤实时搜索：中文名、拼音缩写、全拼、英文代码、拼音+月份组合、直查天勤服务器。"""

    def _make_client(self):
        records = {
            "SHFE.rb2705": {
                "symbol": "SHFE.rb2705", "exchange": "SHFE", "instrument_id": "rb2705",
                "name": "螺纹钢2705", "name_wh": "螺纹2705", "kind": "FUTURE",
                "expired": False, "price_tick": 1.0, "volume_multiple": 10,
                "product_id": "rb", "py_wh": "lw,luowen", "english_name": "lwg,luowengang",
                "category": "黑色", "expire_rest_days": 140,
            },
            "SHFE.au2702": {
                "symbol": "SHFE.au2702", "exchange": "SHFE", "instrument_id": "au2702",
                "name": "黄金2702", "name_wh": "沪金2702", "kind": "FUTURE",
                "expired": False, "price_tick": 0.02, "volume_multiple": 1000,
                "product_id": "au", "py_wh": "hj,hujin", "english_name": "hj,huangjin",
                "category": "贵金属", "expire_rest_days": 60,
            },
            "CZCE.SH701": {
                "symbol": "CZCE.SH701", "exchange": "CZCE", "instrument_id": "SH701",
                "name": "烧碱701", "name_wh": "烧碱701", "kind": "FUTURE",
                "expired": False, "price_tick": 1.0, "volume_multiple": 30,
                "product_id": "SH", "py_wh": "sj,shaojian", "english_name": "sj,shaojian",
                "category": "化工", "expire_rest_days": 30,
            },
            "DCE.p2705": {
                "symbol": "DCE.p2705", "exchange": "DCE", "instrument_id": "p2705",
                "name": "棕榈油2705", "name_wh": "棕榈2705", "kind": "FUTURE",
                "expired": False, "price_tick": 2.0, "volume_multiple": 10,
                "product_id": "p", "py_wh": "zly,zl,zonglv,zonglvyou", "english_name": "zly,zonglvyou",
                "category": "农产品", "expire_rest_days": 145,
            },
        }
        server_extra = {
            "GFEX.lc2709": {
                "symbol": "GFEX.lc2709", "exchange": "GFEX", "instrument_id": "lc2709",
                "name": "碳酸锂2709", "name_wh": "碳酸锂2709", "kind": "FUTURE",
                "expired": False, "price_tick": 20.0, "volume_multiple": 1,
                "product_id": "lc", "py_wh": "tsl,tansuanli", "english_name": "tsl",
                "category": "有色", "expire_rest_days": 270,
            },
        }

        class RichClient:
            connected = True
            catalog_ready = True
            catalog_complete = True

            def __init__(self):
                self.refreshed = 0
                self.server_queries = []

            def run_command(self, cmd, *args, timeout=8.0):
                if cmd == "query_instruments":
                    return sorted(records.keys())
                if cmd == "get_instruments_info":
                    return {s: records[s] for s in args[0] if s in records}
                if cmd == "get_instrument":
                    if args[0] in records:
                        return records[args[0]]
                    raise SymbolNotFoundError(str(args[0]))
                if cmd == "refresh_catalog":
                    self.refreshed += 1
                    return len(records)
                if cmd == "query_server_symbol":
                    self.server_queries.append(list(args[0]))
                    return {s: server_extra[s] for s in args[0] if s in server_extra}
                raise TqClientError(cmd)

        return RichClient()

    def test_chinese_pinyin_english_and_combo_search(self):
        client = self._make_client()
        mgr = InstrumentManager(client)
        # 中文名 / 简称
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="螺纹")], ["SHFE.rb2705"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="棕榈油")], ["DCE.p2705"])
        # 拼音首字母与全拼
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="lwg")], ["SHFE.rb2705"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="hj")], ["SHFE.au2702"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="zly")], ["DCE.p2705"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="shaojian")], ["CZCE.SH701"])
        # 英文品种代码（含大写郑商所）
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="SH")], ["CZCE.SH701"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="rb")], ["SHFE.rb2705"])
        # 拼音缩写 + 月份连写 & 空格多词 & 手机输入法带撇号拼音
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="lw2705")], ["SHFE.rb2705"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="黄金 2702")], ["SHFE.au2702"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="zong'lv'you")], ["DCE.p2705"])
        self.assertEqual([x["symbol"] for x in mgr.list(keyword="shao'jian")], ["CZCE.SH701"])

    def test_live_server_symbol_fallback_and_refresh(self):
        client = self._make_client()
        mgr = InstrumentManager(client)
        # 本地目录尚未加载时带关键词搜索自动先刷一次天勤目录，再按代码直查天勤服务器
        res = mgr.list(keyword="lc2709")
        self.assertEqual([x["symbol"] for x in res], ["GFEX.lc2709"])
        self.assertTrue(len(client.server_queries) >= 1)
        before = client.refreshed
        self.assertGreaterEqual(before, 1)
        # refresh=True 显式再次触发天勤服务端目录刷新
        mgr.list(refresh=True)
        self.assertEqual(client.refreshed, before + 1)


if __name__ == "__main__":
    unittest.main()
