"""标准行情数据结构：对外接口只暴露本模块定义的数据，客户端无需知道底层协议细节。"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

# 国内期货交易所代码
EXCHANGES = ("SHFE", "DCE", "CZCE", "CFFEX", "INE", "GFEX")


def split_symbol(symbol: str) -> tuple[str, str]:
    """拆分合约代码为 (交易所, 合约号)。

    ``SHFE.rb2610`` -> ("SHFE", "rb2610")；无前缀时 exchange 为空串、
    合约号统一小写。用于按交易所分组的展示场景。
    """
    value = (symbol or "").strip()
    if "." in value:
        exchange, _, instrument_id = value.partition(".")
        return exchange.strip().upper(), instrument_id.strip().lower()
    return "", value.lower()


@dataclass(frozen=True)
class QuoteLevel:
    """单档盘口：一档的价格与挂手数（价格 None 表示该档不存在）。"""

    price: Optional[float]
    volume: Optional[float]

    def to_dict(self) -> dict:
        return {"price": self.price, "volume": self.volume}


@dataclass
class MarketQuote:
    """统一后的标准行情快照（屏蔽底层协议字段差异的唯一出口）。

    字段均为基础类型，可直接 JSON 序列化给前端；五档盘口买一在前、
    卖一在前各按盘口方向排列。timestamp 为 epoch 毫秒。
    """

    symbol: str
    exchange: str
    instrument_id: str
    timestamp: Optional[int]  # epoch 毫秒
    last: Optional[float]
    open: Optional[float]
    high: Optional[float]
    low: Optional[float]
    pre_close: Optional[float]
    volume: Optional[float]  # 累计成交量（手）
    open_interest: Optional[float]  # 持仓量（手）
    bid: list[QuoteLevel] = field(default_factory=list)
    ask: list[QuoteLevel] = field(default_factory=list)
    pre_open_interest: Optional[float] = None
    pre_settlement: Optional[float] = None
    trading_time: dict = field(default_factory=dict)
    expire_datetime: Optional[float] = None

    def to_dict(self) -> dict:
        return {
            "symbol": self.symbol,
            "exchange": self.exchange,
            "instrument_id": self.instrument_id,
            "timestamp": self.timestamp,
            "last": self.last,
            "open": self.open,
            "high": self.high,
            "low": self.low,
            "pre_close": self.pre_close,
            "pre_settlement": self.pre_settlement,
            "volume": self.volume,
            "open_interest": self.open_interest,
            "pre_open_interest": self.pre_open_interest,
            "trading_time": self.trading_time,
            "expire_datetime": self.expire_datetime,
            "bid": [level.to_dict() for level in self.bid],
            "ask": [level.to_dict() for level in self.ask],
        }


@dataclass
class Instrument:
    """标准合约目录条目：静态属性（合约号/名称/乘数/最小变动价/剩余天数/交易时段），
    决策评估用它做 tick 取整、手数计算与交易时段核对，前端搜索/列表用它展示。"""

    symbol: str
    exchange: str
    instrument_id: str
    name: str = ""
    kind: str = "FUTURE"
    expired: bool = False
    price_tick: Optional[float] = None
    volume_multiple: Optional[int] = None
    expire_rest_days: Optional[int] = None  # 距到期剩余自然日
    expire_datetime: Optional[float] = None  # 秒级绝对时间，避免目录缓存天数过期
    trading_time: dict = field(default_factory=dict)
    product_id: str = ""
    py_wh: str = ""          # 天勤服务端返回的拼音缩写/全拼（如 "lw,luowen"）
    english_name: str = ""   # 天勤服务端返回的英文/别名（如 "lwg,luowengang"）
    name_wh: str = ""        # 文华风格中文名（如 "棕榈油2701"）
    category: str = ""       # 官方板块中文名（如 "黑色金属"）

    def to_dict(self) -> dict:
        return {
            "symbol": self.symbol,
            "exchange": self.exchange,
            "instrument_id": self.instrument_id,
            "name": self.name,
            "name_wh": self.name_wh,
            "kind": self.kind,
            "expired": self.expired,
            "price_tick": self.price_tick,
            "volume_multiple": self.volume_multiple,
            "expire_rest_days": self.expire_rest_days,
            "expire_datetime": self.expire_datetime,
            "trading_time": self.trading_time,
            "product_id": self.product_id,
            "py_wh": self.py_wh,
            "english_name": self.english_name,
            "category": self.category,
        }
