"""行情归一化：把 DIFF 实时行情快照转换成统一的标准行情对象。"""

from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from .model import MarketQuote, QuoteLevel, split_symbol


def _number(value: Any) -> Optional[float]:
    """把任意来源的字段值安全转成有限浮点数（None/非数值/NaN/Inf 一律归 None）。"""
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return number


def _first_number(quote: Any, *names: str) -> Optional[float]:
    """按优先级依次读取字段，返回首个有限浮点数（兼容 DIFF highest/lowest 与 high/low）。"""
    for name in names:
        value = _number(getattr(quote, name, None))
        if value is not None:
            return value
    return None


def normalize_trading_time(raw: Any) -> dict:
    """将交易时段归一化为 {'day': [[start, end], ...], 'night': [...]}。"""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raw = {key: getattr(raw, key, []) for key in ("day", "night")}
    output: dict[str, list[list[str]]] = {}
    for key in ("day", "night"):
        items = raw.get(key)
        if not isinstance(items, (list, tuple)):
            continue
        cleaned = [
            [str(pair[0]), str(pair[1])]
            for pair in items[:10]
            if isinstance(pair, (list, tuple)) and len(pair) == 2
            and all(isinstance(v, str) and v for v in pair)
        ]
        if cleaned:
            output[key] = cleaned
    return output


def _epoch_ms(value: Any) -> Optional[int]:
    """把行情时间戳归一化为 epoch 毫秒整数（兼容 ISO 字符串与纳秒/毫秒数值）。"""
    if value is None:
        return None
    if isinstance(value, str) and "-" in value:
        try:
            dt = datetime.fromisoformat(value)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone(timedelta(hours=8)))
            return int(dt.timestamp() * 1000)
        except ValueError:
            return None
    astype = getattr(value, "astype", None)
    if astype is not None:
        try:
            return int(astype("datetime64[ms]").astype("int64"))
        except (TypeError, ValueError):
            pass
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def _levels(quote: Any, side: str) -> list[QuoteLevel]:
    """提取五档盘口的某一侧（bid/ask），遇到首个全空档位即截断。"""
    output: list[QuoteLevel] = []
    for index in range(1, 6):
        price = _number(getattr(quote, f"{side}_price{index}", None))
        volume = _number(getattr(quote, f"{side}_volume{index}", None))
        if price is None and volume is None:
            break  # 之后档位都为空，截断到有效深度
        output.append(QuoteLevel(price, volume))
    return output


def to_market_quote(symbol: str, quote: Any) -> Optional[MarketQuote]:
    """把 DIFF 快照对象归一化为 :class:`MarketQuote`（行情链路的统一出口）。"""
    exchange, instrument_id = split_symbol(symbol)
    last = _number(getattr(quote, "last_price", None))
    if last is None:
        return None
    trading_time = normalize_trading_time(getattr(quote, "trading_time", None))
    pre_settlement = _first_number(quote, "pre_settlement")
    pre_close = _first_number(quote, "pre_close", "pre_settlement")
    return MarketQuote(
        symbol=symbol,
        exchange=exchange,
        instrument_id=instrument_id,
        timestamp=_epoch_ms(getattr(quote, "datetime", None)),
        last=last,
        open=_number(getattr(quote, "open", None)),
        high=_first_number(quote, "highest", "high"),
        low=_first_number(quote, "lowest", "low"),
        pre_close=pre_close,
        pre_settlement=pre_settlement,
        volume=_number(getattr(quote, "volume", None)),
        open_interest=_number(getattr(quote, "open_interest", None)),
        bid=_levels(quote, "bid"),
        ask=_levels(quote, "ask"),
        pre_open_interest=_number(getattr(quote, "pre_open_interest", None)),
        trading_time=trading_time,
        expire_datetime=_number(getattr(quote, "expire_datetime", None)),
    )
