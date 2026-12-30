"""合约发现：不手工维护合约列表，从 TqSdk 动态建立自己的合约目录。

- 期货：query_quotes(FUTURE) 全量拉取（首次调用后缓存）。
- 期权：按标的懒查询 query_options(underlying)，不默认订阅。
- 记录统一为 market.model.Instrument 结构（symbol / exchange / instrument_id /
  name / expired / price_tick / volume_multiple）。
"""

from __future__ import annotations

import re
import threading
import time
from typing import Optional

from market.model import EXCHANGES, Instrument
from .client import SymbolNotFoundError, TqClient, TqClientError

# 识别像合约代码的纯 ASCII 查询（如 rb2705、SHFE.rb2705、IF2609、SH701），用于直查天勤服务器
_CODE_QUERY_RE = re.compile(r"^[A-Za-z0-9._@-]{2,36}$")
_ALPHA_DIGIT_RE = re.compile(r"^([a-zA-Z]+)(\d{1,4})$")

# 常见中文俗称/全称别名补充（天勤 instrument_name 偏简称，如"沪金"/"螺纹"/"沪深"，补充常用搜词）
_CN_PRODUCT_ALIASES: dict[str, tuple[str, ...]] = {
    "au": ("黄金", "金", "沪金"),
    "ag": ("白银", "银", "沪银"),
    "cu": ("铜", "沪铜", "阴极铜"),
    "al": ("铝", "沪铝"),
    "zn": ("锌", "沪锌"),
    "pb": ("铅", "沪铅"),
    "ni": ("镍", "沪镍"),
    "sn": ("锡", "沪锡"),
    "rb": ("螺纹钢", "螺纹"),
    "hc": ("热轧卷板", "热卷"),
    "ss": ("不锈钢",),
    "i": ("铁矿石", "铁矿"),
    "j": ("焦炭",),
    "jm": ("焦煤",),
    "sc": ("原油", "上海原油"),
    "fu": ("燃油", "燃料油"),
    "bu": ("沥青",),
    "ru": ("橡胶", "天然橡胶"),
    "l": ("塑料", "聚乙烯"),
    "v": ("pvc", "聚氯乙烯"),
    "pp": ("聚丙烯",),
    "ta": ("pta", "精对苯二甲酸"),
    "ma": ("甲醇",),
    "fg": ("玻璃",),
    "sa": ("纯碱",),
    "sr": ("白糖",),
    "cf": ("棉花", "郑棉"),
    "p": ("棕榈油", "棕榈"),
    "y": ("豆油",),
    "m": ("豆粕",),
    "oi": ("菜油", "菜籽油"),
    "rm": ("菜粕",),
    "if": ("沪深300", "股指"),
    "ih": ("上证50", "股指"),
    "ic": ("中证500", "股指"),
    "im": ("中证1000", "股指"),
    "t": ("十年国债", "10年国债", "国债"),
    "tf": ("五年国债", "5年国债", "国债"),
    "ts": ("二年国债", "2年国债", "国债"),
    "tl": ("三十年国债", "30年国债", "国债"),
    "ec": ("集运指数", "欧线", "航运"),
    "lc": ("碳酸锂",),
    "si": ("工业硅",),
    "ps": ("多晶硅",),
}


def _record_to_instrument(record: dict) -> Instrument:
    """把底层合约字典统一转为 Instrument 对象（含拼音缩写/英文名/品种代码/板块）。"""
    return Instrument(
        symbol=record["symbol"],
        exchange=record["exchange"],
        instrument_id=record["instrument_id"],
        name=record["name"],
        kind=record["kind"],
        expired=bool(record.get("expired", False)),
        price_tick=float(record.get("price_tick") or 0.0),
        volume_multiple=int(record.get("volume_multiple") or 1),
        expire_rest_days=record.get("expire_rest_days"),
        expire_datetime=record.get("expire_datetime"),
        trading_time=record.get("trading_time") or {},
        product_id=str(record.get("product_id") or ""),
        py_wh=str(record.get("py_wh") or ""),
        english_name=str(record.get("english_name") or ""),
        name_wh=str(record.get("name_wh") or ""),
        category=str(record.get("category") or ""),
    )


def _match_score(item: Instrument, raw_keyword: str) -> Optional[int]:
    """多维度合约匹配与相关性打分（越小越靠前；不匹配返回 None）。

    支持：
      - 中文全称/简称（螺纹、螺纹钢、黄金、沪金、豆粕、棕榈油、烧碱）
      - 拼音首字母与全拼（lw、lwg、luowen、hj、hujin、dp、zly、sj）
      - 英文品种代码与合约代码（rb、au、m、SH、IF、rb2705、SHFE.rb2705）
      - 拼音/代码 + 月份组合（lw2705、hj2612、螺纹 2705）
      - 交易所与板块名（SHFE、黑色、贵金属、农产品）
    """
    # 兼容手机输入法拼音未上屏带撇号（如 zong'lv'you、shao'jian）
    kw = re.sub(r"['’`]+", "", raw_keyword.strip().lower())
    if not kw:
        return 0

    sym_l = item.symbol.lower()
    inst_l = item.instrument_id.lower()
    prod_l = (item.product_id or "").lower()
    if not prod_l:
        m_prod = re.match(r"^([a-zA-Z]+)", item.instrument_id)
        if m_prod:
            prod_l = m_prod.group(1).lower()
    name_l = item.name.lower()
    name_wh_l = (item.name_wh or "").lower()
    exch_l = item.exchange.lower()
    cat_l = (item.category or "").lower()
    py_tokens = [t.strip().lower() for t in (item.py_wh or "").split(",") if t.strip()]
    en_tokens = [t.strip().lower() for t in (item.english_name or "").split(",") if t.strip()]
    cn_aliases = [a.lower() for a in _CN_PRODUCT_ALIASES.get(prod_l, ())]
    all_alias_tokens = py_tokens + en_tokens + cn_aliases

    def _single_token_score(tok: str) -> Optional[int]:
        has_dot = "." in tok
        if tok == sym_l or tok == inst_l:
            return 0
        if (prod_l and tok == prod_l) or tok in all_alias_tokens:
            return 1
        if (
            inst_l.startswith(tok)
            or (has_dot and sym_l.startswith(tok))
            or name_l.startswith(tok)
            or (name_wh_l and name_wh_l.startswith(tok))
            or any(t.startswith(tok) for t in all_alias_tokens)
        ):
            return 2
        # 支持拼音缩写 + 月份连写（如 lw2705、hj2612、zly2701）
        m_ad = _ALPHA_DIGIT_RE.match(tok)
        if m_ad:
            alpha, digits = m_ad.group(1), m_ad.group(2)
            alpha_hit = (
                (prod_l and (prod_l == alpha or prod_l.startswith(alpha)))
                or any(t == alpha or t.startswith(alpha) for t in all_alias_tokens)
            )
            if alpha_hit and digits in inst_l:
                return 2 if inst_l.endswith(digits) else 3
        if (
            tok in inst_l
            or (has_dot and tok in sym_l)
            or tok in name_l
            or (name_wh_l and tok in name_wh_l)
            or any(tok in t for t in all_alias_tokens)
            or tok == exch_l
            or (cat_l and tok in cat_l)
        ):
            return 4
        return None

    # 先尝试整串直接匹配（覆盖无空格输入）
    direct = _single_token_score(kw)
    if direct is not None:
        return direct

    # 支持空格/逗号分隔的多词交集（如 "螺纹 2705"、"SHFE 黄金"）
    parts = [p for p in re.split(r"[\s,，]+", kw) if p]
    if len(parts) <= 1:
        return None
    scores: list[int] = []
    for p in parts:
        sc = _single_token_score(p)
        if sc is None:
            return None
        scores.append(sc)
    return max(scores) + 1

# 国内交易所合约代码大小写规范：上期所/大商所/能源/广期所小写，中金所/郑商所大写。
EXCHANGE_INSTRUMENT_CASE: dict[str, str] = {
    "SHFE": "lower", "DCE": "lower", "INE": "lower", "GFEX": "lower",
    "CZCE": "upper", "CFFEX": "upper",
}


def canonical_instrument(exchange: str, instrument: str) -> str:
    """按交易所规范返回合约代码大小写（如 IF2609、sr609）。"""
    case = EXCHANGE_INSTRUMENT_CASE.get(exchange.upper(), "lower")
    return instrument.upper() if case == "upper" else instrument.lower()


def build_symbol_variants(exchange: str, instrument: str) -> list[str]:
    """给定交易所与代码，生成去重后的候选写法（规范写法优先）。"""
    variants: list[str] = []
    canonical = canonical_instrument(exchange, instrument)
    for value in (canonical, instrument.upper(), instrument.lower(), instrument):
        candidate = f"{exchange.upper()}.{value}"
        if candidate not in variants:
            variants.append(candidate)
    return variants


class InstrumentManager:
    def __init__(self, client: TqClient) -> None:
        self._client = client
        self._lock = threading.Lock()
        self._futures: Optional[list[str]] = None
        self._cached_complete = False   # _futures 建立时目录是否已完整
        self._info_cache: dict[str, Instrument] = {}
        self._failed_cache: dict[str, float] = {}  # 失败查询的冷却（避免轮询反复触发超时命令）
        self._last_auto_refresh: float = 0.0

    def futures(self, refresh: bool = False) -> list[str]:
        """全部期货行情代码（如 ``SHFE.rb2610``），首次从 TqSdk 拉取后缓存。

        v1.1.3 桌面验收发现的缺陷：首查几乎总发生在冷启动、目录还是内置兜底时，
        若缓存不感知完整性，内置目录会被永久钉死（/status 轮询一直端着 156 条，
        完整目录下载完成后也不更新，直到重启）。因此缓存记录建立时的完整性，
        目录转为完整后的首次访问自动重查一次（仅一次，不增加常态开销）。
        """
        with self._lock:
            complete = bool(getattr(self._client, "catalog_complete", False))
            if self._futures is None or refresh or (complete and not self._cached_complete):
                symbols = self._client.run_command("query_instruments", timeout=30.0)
                if complete and not self._cached_complete:
                    # 完整目录就绪时清掉内置兜底阶段缓存的旧字段，确保补齐 expire_datetime / trading_time
                    self._info_cache.clear()
                    self._failed_cache.clear()
                self._futures = symbols
                self._cached_complete = complete
            return list(self._futures)

    def list(self, exchange: str = "", keyword: str = "", refresh: bool = False,
             limit: int = 0) -> list[dict]:
        """实时合约搜索与目录查询（直连天勤服务器 ins_query，不依赖写死清单）。

        执行流程：
        1. refresh=True 时向天勤服务器重新拉取最新国内活跃期货列表并清空缓存；
        2. 按交易所过滤并批量补齐精简 record（含中文名/拼音缩写 py_wh/英文名/板块）；
        3. 有 keyword 时执行多维匹配（中文、拼音首字母、全拼、英文代码、拼音+月份组合）并按相关性排序；
        4. 当 keyword 形态像合约代码且本地列表无精确命中时，直接向天勤服务器按合约代码实时点查。
        """
        exchange = exchange.upper()
        kw = (keyword or "").strip()
        need_live_refresh = bool(refresh)
        if kw and (not self._futures or not getattr(self._client, "catalog_complete", True)):
            need_live_refresh = True
        if need_live_refresh:
            try:
                self._client.run_command("refresh_catalog", True, timeout=15.0)
                self._last_auto_refresh = time.monotonic()
            except TqClientError:
                pass
            with self._lock:
                self._futures = None
                self._info_cache.clear()
                self._failed_cache.clear()

        candidates: list[str] = []
        for symbol in self.futures(refresh=need_live_refresh):
            if exchange and not symbol.startswith(exchange + "."):
                continue
            candidates.append(symbol)
            if limit and not kw and len(candidates) >= limit:
                break

        missing = [symbol for symbol in candidates if symbol not in self._info_cache]
        if missing:
            records = self._client.run_command("get_instruments_info", missing, timeout=120.0)
            with self._lock:
                for symbol, record in records.items():
                    if not record:
                        continue
                    self._info_cache[symbol] = _record_to_instrument(record)

        ranked: list[tuple[int, int, str, Instrument]] = []
        seen_symbols: set[str] = set()
        for symbol in candidates:
            item = self._info_cache.get(symbol)
            if item is None:
                continue
            if kw:
                score = _match_score(item, kw)
                if score is None:
                    continue
            else:
                score = 0
            seen_symbols.add(item.symbol)
            rest = item.expire_rest_days if item.expire_rest_days is not None else 99999
            ranked.append((score, rest, item.symbol, item))

        # 当搜索词像合约代码（含数字或点号）且尚无精确命中时，直接向天勤服务器实时点查
        if kw and _CODE_QUERY_RE.match(kw) and (any(ch.isdigit() for ch in kw) or "." in kw):
            has_exact = any(r[0] == 0 for r in ranked)
            if not has_exact:
                server_candidates = self._build_server_query_ids(kw, exchange)
                if server_candidates:
                    try:
                        found = self._client.run_command("query_server_symbol", server_candidates, timeout=8.0)
                    except TqClientError:
                        found = {}
                    if isinstance(found, dict):
                        for rec in found.values():
                            if not isinstance(rec, dict) or rec.get("expired"):
                                continue
                            inst = _record_to_instrument(rec)
                            if exchange and inst.exchange != exchange:
                                continue
                            with self._lock:
                                self._info_cache[inst.symbol] = inst
                            if inst.symbol not in seen_symbols:
                                seen_symbols.add(inst.symbol)
                                rest = inst.expire_rest_days if inst.expire_rest_days is not None else 99999
                                ranked.append((0, rest, inst.symbol, inst))

        # 若带关键词搜索本地零命中且距上次实时刷新超过 30 秒，再向天勤服务器实时重拉一次目录重试
        if kw and not ranked and not need_live_refresh and (time.monotonic() - self._last_auto_refresh) > 30.0:
            self._last_auto_refresh = time.monotonic()
            try:
                refreshed = self._client.run_command("refresh_catalog", True, timeout=15.0)
            except TqClientError:
                refreshed = 0
            if refreshed:
                with self._lock:
                    self._futures = None
                    self._info_cache.clear()
                    self._failed_cache.clear()
                return self.list(exchange=exchange, keyword=kw, refresh=False, limit=limit)

        if kw:
            ranked.sort(key=lambda row: (row[0], row[1], row[2]))
        else:
            ranked.sort(key=lambda row: row[2])

        if limit and limit > 0:
            ranked = ranked[:limit]
        return [row[3].to_dict() for row in ranked]

    @staticmethod
    def _build_server_query_ids(keyword: str, exchange: str = "") -> list[str]:
        """根据用户输入的代码片段构造发往天勤 ins_query 的候选合约 ID。"""
        val = keyword.strip()
        if "." in val:
            ex, _, code = val.partition(".")
            ex_u = ex.upper()
            if ex_u in EXCHANGES and code:
                return build_symbol_variants(ex_u, code)
            return [val]
        exchanges = [exchange] if exchange in EXCHANGES else list(EXCHANGES)
        out: list[str] = []
        for ex in exchanges:
            cand = f"{ex}.{canonical_instrument(ex, val)}"
            if cand not in out:
                out.append(cand)
        return out

    def get(self, symbol: str) -> Optional[Instrument]:
        """按代码查单只合约，返回面向展示/评估的 Instrument 对象。

        查询链路：normalize_symbol 规范化代码（自动补交易所前缀/统一大小写）
        → 走客户端命令 get_instrument 取 record → 转成 Instrument
        （失败有 _failed_cache 冷却，避免前端轮询反复触发慢查询）。

        Args:
            symbol: 任意形态的合约代码（"rb2610"/"SHFE.rb2610"/"SR609" 均可）。

        Returns:
            Instrument 实例；查不到返回 None。
        """
        normalized = normalize_symbol(self._client, symbol)
        if normalized is None:
            return None
        with self._lock:
            cached = self._info_cache.get(normalized)
            if cached is not None:
                return cached
            cooled = self._failed_cache.get(normalized)
            if cooled is not None:
                if time.monotonic() - cooled < 10.0:
                    return None
                self._failed_cache.pop(normalized, None)
        try:
            record = self._client.run_command("get_instrument", normalized, timeout=8.0)
        except SymbolNotFoundError:
            # 目录已就绪但查无此合约：get 返回 None 仅此一种含义，供订阅层严格拒绝
            with self._lock:
                self._failed_cache[normalized] = time.monotonic()
            return None
        except TqClientError:
            # 目录未就绪等暂时性失败：向上抛，由订阅层决定降级
            raise
        item = _record_to_instrument(record)
        with self._lock:
            self._info_cache[normalized] = item
        return item

    def options(self, underlying: str) -> list[str]:
        """某标的所有期权行情代码（按需查询，不订阅）。"""
        normalized = normalize_symbol(self._client, underlying)
        if normalized is None:
            raise TqClientError(f"无法解析标的合约：{underlying}")
        return self._client.run_command("query_options", normalized, timeout=20.0)

    def default_symbols(self, products: tuple[str, ...] = ("rb", "au", "m")) -> list[str]:
        """按主流品种动态挑选未过期、非临近交割的近期主力合约，避免硬编码旧月合约失效。"""
        import re
        try:
            all_futures = self.futures()
        except Exception:
            return []
        if not all_futures:
            return []
        by_product: dict[str, list[str]] = {}
        for sym in all_futures:
            _, _, inst = sym.partition(".")
            m = re.match(r"^([a-zA-Z]+)(\d{3,4})$", inst)
            if not m:
                continue
            by_product.setdefault(m.group(1).lower(), []).append(sym)
        now = time.time()
        picked: list[str] = []
        for prod in products:
            candidates = sorted(by_product.get(prod.lower(), []))
            if not candidates:
                continue
            chosen = None
            # 优先选剩余天数 > 15 天的最近合约（避开临近交割合约）
            for sym in candidates:
                info = self._info_cache.get(sym)
                if info is None:
                    try:
                        info = self.get(sym)
                    except Exception:
                        info = None
                if info is not None:
                    if info.expired:
                        continue
                    exp = info.expire_datetime
                    if exp is not None and (exp - now) <= 15 * 86400:
                        continue
                    if exp is None and info.expire_rest_days is not None and info.expire_rest_days <= 15:
                        continue
                chosen = sym
                break
            picked.append(chosen or candidates[0])
        if not picked and all_futures:
            picked = all_futures[:3]
        return picked


def normalize_symbol(client: TqClient, symbol: str) -> Optional[str]:
    """把任意写法归一化成 TqSdk 规范代码（按交易所决定大小写）。

    已带交易所前缀时直接规范化；裸代码先在本地索引 O(1) 命中，再向天勤批量点查或逐交易所回退，
    避免手工维护 品种->交易所 映射表，同时杜绝多轮无效网络往返。
    """
    value = (symbol or "").strip()
    if not value:
        return None
    upper = value.upper()
    if "." in upper:
        exchange, instrument = upper.split(".", 1)
        if exchange in EXCHANGES and instrument:
            return f"{exchange}.{canonical_instrument(exchange, instrument)}"
        return None
    # 1. 优先命中客户端本地已拉取的天勤目录（零网络开销）
    file_entry = getattr(client, "_file_entry", None)
    if callable(file_entry):
        for exchange in EXCHANGES:
            candidate = f"{exchange}.{canonical_instrument(exchange, upper)}"
            try:
                if file_entry(candidate) is not None:
                    return candidate
            except Exception:
                pass
    # 2. 若支持批量直查天勤服务器，一次往返完成 6 个交易所解析
    candidates = [f"{exchange}.{canonical_instrument(exchange, upper)}" for exchange in EXCHANGES]
    try:
        found = client.run_command("query_server_symbol", candidates, timeout=8.0)
        if isinstance(found, dict) and found:
            for cand in candidates:
                if cand in found:
                    return cand
            return next(iter(found.keys()))
    except Exception:
        pass
    # 3. 兼容仅实现 get_instrument 的模拟客户端
    for candidate in candidates:
        try:
            client.run_command("get_instrument", candidate, timeout=8.0)
            return candidate
        except Exception:
            continue
    return None
