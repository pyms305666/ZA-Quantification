"""决策评估引擎：多周期、多因子评分，输出做多/做空/观望建议与交易参数。

评分构成（0-100，多空对称）：
- 趋势因子 40 分：趋势及确认周期均线排列、MACD 方向、多周期共振
- 动量因子 25 分：执行及确认周期 20 根突破、RSI 区间、KDJ 相对位置
- 量仓因子 20 分：放量确认、持仓量增减与价格方向
- 风险因子 15 分：ATR 波动水平、布林带位置

信号门槛：总分 >= 60 且多空分差 >= 15，否则观望。
风控：单笔最大亏损（默认 900 元）→ 手数 = 亏损额 ÷（止损距离 × 合约乘数）。

只输出评估建议，不自动交易。
"""

from __future__ import annotations

import math
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
import time
from typing import Optional

from config import RiskConfig
from .indicators import atr, boll, ema, kdj, macd, rsi
from .model import Instrument
from .validation_snapshot import HISTORY
from .decision_profiles import LABELS, PROFILES, prepare, validate_risk

PERIOD_DAILY = 86400
PERIOD_H60 = 3600
PERIOD_M15 = 900
PERIOD_M5 = 300

SIGNAL_LONG = "做多"
SIGNAL_SHORT = "做空"
SIGNAL_FLAT = "观望"

MIN_SCORE = 60
MIN_GAP = 15


def _closes(bars: list[dict]) -> list[float]:
    """提取收盘价序列（指标计算的通用前置步骤）。"""
    return [float(bar["close"]) for bar in bars]


def _highs(bars: list[dict]) -> list[float]:
    return [float(bar["high"]) for bar in bars]


def _lows(bars: list[dict]) -> list[float]:
    return [float(bar["low"]) for bar in bars]


def _volumes(bars: list[dict]) -> list[float]:
    return [float(bar["volume"]) for bar in bars]


def _round_tick(value: float | Decimal, tick: float, upward: bool = False) -> float:
    """把价格取整到最小变动价位的整数倍（止损向下取、目标向上取，保守方向）。

    Args:
        value: 待取整价格。 tick: 合约最小变动价位。
        upward: True 向上取整（目标位），False 向下取整（止损位）。

    Returns:
        对齐到 tick 网格的价格（先用十进制计算完整跳数，再转回展示值）。
    """
    if tick <= 0:
        return value
    step = Decimal(str(tick))
    ticks = (Decimal(str(value)) / step).to_integral_value(
        rounding=ROUND_CEILING if upward else ROUND_FLOOR)
    return float(ticks * step)


def _ma_state(ema_short: Optional[float], ema_long: Optional[float], price: float) -> int:
    """均线状态：1=多头排列，-1=空头排列，0=粘合（死区 0.05% × 价格）。"""
    if ema_short is None or ema_long is None:
        return 0
    threshold = max(abs(price), 1.0) * 0.0005
    if ema_short - ema_long > threshold:
        return 1
    if ema_long - ema_short > threshold:
        return -1
    return 0


def _macd_state(closes: list[float]) -> int:
    """MACD 状态：1=DIF 在上，-1=DIF 在下，0=粘合。

    死区取 MACD 自身量级的 0.1%（下限 0.001）：线性序列 DIF==DEA 判为粘合，
    真实趋势（DIF 与 DEA 拉开）正常触发。
    """
    dif, dea, _ = macd(closes)
    if dif is None or dea is None:
        return 0
    threshold = max(abs(dif), abs(dea), 1.0) * 1e-3
    gap = dif - dea
    if gap > threshold:
        return 1
    if gap < -threshold:
        return -1
    return 0


def _trend_factor(daily: list[dict], h60: list[dict], trend_windows=(20, 60),
                  trend_label="日线", confirm_label="60分钟") -> tuple[float, float, list[str]]:
    """趋势因子（满分 40）。返回 (多分, 空分, 依据列表)。"""
    long_score, short_score = 0.0, 0.0
    notes: list[str] = []
    daily_closes = _closes(daily)
    h60_closes = _closes(h60)

    daily_state = 0
    # 趋势周期（24 分）
    if len(daily_closes) >= 30:
        ema20, ema60 = ema(daily_closes, trend_windows[0]), ema(daily_closes, trend_windows[1])
        daily_state = ma_state = _ma_state(ema20, ema60, daily_closes[-1])
        macd_state = _macd_state(daily_closes)
        if ma_state > 0:
            long_score += 6
            notes.append(f"{trend_label} EMA{trend_windows[0]}>EMA{trend_windows[1]} 多头排列（+6）")
        elif ma_state < 0:
            short_score += 6
            notes.append(f"{trend_label} EMA{trend_windows[0]}<EMA{trend_windows[1]} 空头排列（+6）")
        if ema20 is not None:
            threshold = max(abs(daily_closes[-1]), 1.0) * 0.0005
            if daily_closes[-1] > ema20 + threshold:
                long_score += 6
                notes.append(f"{trend_label}收盘站上 EMA{trend_windows[0]}（+6）")
            elif daily_closes[-1] < ema20 - threshold:
                short_score += 6
                notes.append(f"{trend_label}收盘跌破 EMA{trend_windows[0]}（+6）")
        if macd_state > 0:
            long_score += 6
            notes.append(f"{trend_label} MACD DIF 在 DEA 上方（+6）")
        elif macd_state < 0:
            short_score += 6
            notes.append(f"{trend_label} MACD DIF 在 DEA 下方（+6）")
        if ma_state > 0 and macd_state > 0:
            long_score += 6
            notes.append(f"{trend_label}均线+MACD 多头共振（+6）")
        elif ma_state < 0 and macd_state < 0:
            short_score += 6
            notes.append(f"{trend_label}均线+MACD 空头共振（+6）")

    # 60 分钟（16 分）
    if len(h60_closes) >= 30:
        ema20, ema60 = ema(h60_closes, 20), ema(h60_closes, 60)
        ma_state = _ma_state(ema20, ema60, h60_closes[-1])
        macd_state = _macd_state(h60_closes)
        if ma_state > 0:
            long_score += 4
            notes.append(f"{confirm_label} EMA20>EMA60 多头排列（+4）")
        elif ma_state < 0:
            short_score += 4
            notes.append(f"{confirm_label} EMA20<EMA60 空头排列（+4）")
        if macd_state > 0:
            long_score += 4
            notes.append(f"{confirm_label} MACD DIF 在 DEA 上方（+4）")
        elif macd_state < 0:
            short_score += 4
            notes.append(f"{confirm_label} MACD DIF 在 DEA 下方（+4）")
        if daily_state > 0 and ma_state > 0:
            long_score += 8
            notes.append(f"{trend_label}+{confirm_label} 多头共振（+8）")
        elif daily_state < 0 and ma_state < 0:
            short_score += 8
            notes.append(f"{trend_label}+{confirm_label} 空头共振（+8）")

    return min(long_score, 40.0), min(short_score, 40.0), notes


def _momentum_factor(m5: list[dict], h60: list[dict], execution_label="5分钟",
                     confirm_label="60分钟") -> tuple[float, float, list[str]]:
    """动量因子（满分 25）。"""
    long_score, short_score = 0.0, 0.0
    notes: list[str] = []
    m5_closes = _closes(m5)
    m5_highs = _highs(m5)
    m5_lows = _lows(m5)

    if len(m5) >= 22:
        breakout_high = max(m5_highs[-21:-1])
        breakout_low = min(m5_lows[-21:-1])
        if m5_closes[-1] > breakout_high:
            long_score += 8
            notes.append(f"{execution_label}突破20根高点 {breakout_high:.2f}（+8）")
        elif m5_closes[-1] < breakout_low:
            short_score += 8
            notes.append(f"{execution_label}跌破20根低点 {breakout_low:.2f}（+8）")
        rsi14 = rsi(m5_closes, 14)
        if rsi14 is not None:
            if 50 < rsi14 <= 70:
                long_score += 5
                notes.append(f"RSI(14)={rsi14:.1f} 多头区间（+5）")
            elif 30 <= rsi14 < 50:
                short_score += 5
                notes.append(f"RSI(14)={rsi14:.1f} 空头区间（+5）")
            elif rsi14 > 70:
                short_score += 3
                notes.append(f"RSI(14)={rsi14:.1f} 超买，追多风险（空+3）")
            elif rsi14 < 30:
                long_score += 3
                notes.append(f"RSI(14)={rsi14:.1f} 超卖，追空风险（多+3）")
        k_value, d_value, _ = kdj(m5_highs, m5_lows, m5_closes)
        if k_value is not None and d_value is not None:
            if k_value > d_value:
                long_score += 6
                notes.append("KDJ K 在 D 上方（+6）")
            elif k_value < d_value:
                short_score += 6
                notes.append("KDJ K 在 D 下方（+6）")

    # 长线两种角色都用同一日线，突破只计一次执行分。
    if confirm_label != execution_label and len(h60) >= 22:
        h60_highs, h60_lows, h60_closes = _highs(h60), _lows(h60), _closes(h60)
        if h60_closes[-1] > max(h60_highs[-21:-1]):
            long_score += 6
            notes.append(f"{confirm_label}突破20根高点（+6）")
        elif h60_closes[-1] < min(h60_lows[-21:-1]):
            short_score += 6
            notes.append(f"{confirm_label}跌破20根低点（+6）")

    return min(long_score, 25.0), min(short_score, 25.0), notes


def _volume_oi_factor(m5: list[dict], daily: list[dict], quote: dict,
                      execution_label="5分钟", volume_label="当日") -> tuple[float, float, list[str]]:
    """量仓因子（满分 20）。"""
    long_score, short_score = 0.0, 0.0
    notes: list[str] = []
    volumes = _volumes(m5)
    if len(m5) >= 22 and m5[-1].get("volume", 0) > 0:
        average = sum(volumes[-21:-1]) / 20
        last_volume = volumes[-1]
        if last_volume >= average * 1.5:
            if m5[-1]["close"] > m5[-1]["open"]:
                long_score += 7
                notes.append(f"{execution_label}放量阳线确认（+7）")
            elif m5[-1]["close"] < m5[-1]["open"]:
                short_score += 7
                notes.append(f"{execution_label}放量阴线确认（+7）")
    last_price = float(quote.get("last") or 0)
    open_interest = float(quote.get("open_interest") or 0)
    # 平价或缺失比较基准都不能推出价格方向。保留旧接口传入的主动方向。
    change = last_price - float(quote.get("pre_close") or last_price)
    direction = change if quote.get("pre_close") else {"buy": 1, "sell": -1}.get(quote.get("direction"), 0)
    pre_oi = float(quote.get("pre_open_interest") or 0)
    if last_price > 0 and open_interest > 0 and pre_oi > 0 and direction:
        oi_delta = open_interest - pre_oi
        if oi_delta > 0:
            if direction > 0:
                long_score += 6
                notes.append(f"持仓量增加 {oi_delta:.0f} 手，增仓上行（+6）")
            else:
                short_score += 6
                notes.append(f"持仓量增加 {oi_delta:.0f} 手，增仓下行（+6）")
        elif oi_delta < 0:
            if direction > 0:
                long_score += 4
                notes.append("持仓量减少但价格上行，空头离场（+4）")
            else:
                short_score += 4
                notes.append("持仓量减少但价格下行，多头离场（+4）")
    if len(daily) >= 3 and daily[-2]["volume"] > 0 and daily[-1]["volume"] > daily[-2]["volume"] * 1.3:
        if change > 0:
            long_score += 7
            notes.append(f"{volume_label}成交显著放大且价格上行（+7）")
        elif change < 0:
            short_score += 7
            notes.append(f"{volume_label}成交显著放大且价格下行（+7）")
    return min(long_score, 20.0), min(short_score, 20.0), notes


def _risk_factor(m5: list[dict], daily: list[dict], quote: dict, atr_value=None) -> tuple[float, float, list[str]]:
    """风险因子（满分 15，多空共用）。"""
    notes: list[str] = []
    base = 10.0
    last = float(quote.get("last") or 0)
    if last > 0:
        m5_closes = _closes(m5)
        if atr_value is None:
            atr_value = atr(_highs(m5), _lows(m5), m5_closes)
        if atr_value is not None and atr_value > 0:
            atr_pct = atr_value / last * 100
            if atr_pct < 1.0:
                base += 3
                notes.append(f"ATR={atr_value:.2f}（{atr_pct:.2f}%）波动温和（+3）")
            elif atr_pct > 3.0:
                base -= 4
                notes.append(f"ATR={atr_value:.2f}（{atr_pct:.2f}%）波动过大，风险上调（-4）")
            else:
                base += 1
                notes.append(f"ATR={atr_value:.2f}（{atr_pct:.2f}%）波动正常（+1）")
        if len(m5_closes) >= 20:
            mid, upper, lower = boll(m5_closes)
            if mid is not None and upper is not None and lower is not None and upper > lower:
                position = (m5_closes[-1] - lower) / (upper - lower)
                if 0.25 <= position <= 0.75:
                    base += 2
                    notes.append("价格位于布林带中部，追价风险低（+2）")
    return max(0.0, min(15.0, base)), max(0.0, min(15.0, base)), notes


def evaluate(instrument: Instrument, quote: dict, klines: dict[int, list[dict]],
             risk: RiskConfig, mode: str = "legacy", now_ms=None) -> dict:
    """综合评估一个合约：多因子打分 → 方向判定 → 止损/目标/手数计算。

    Args:
        instrument: 合约静态信息（取最小变动价位与合约乘数）。
        quote: 实时报价 dict（需要 last/open_interest/pre_close/direction 等键）。
        klines: {周期秒: 标准 K 线列表}，需要日线/60 分/5 分三个周期。
        risk: 风险参数（账户权益、单笔最大亏损、最大手数）。

    Returns:
        评估结果 dict：direction（做多/做空/观望）、score_long/score_short/score、
        entry/stop/target1/target2（均按 tick 取整）、contracts（按单笔风险反推的
        手数；一手超出风险预算时为 0）、rationale（评分依据的可读列表，直接供前端展示）、
        data_ok（数据是否充足；False 时所有交易参数为 None）。
        数据不足（K 线 <30 根或无最新价）时返回观望且 data_ok=False，绝不硬评。
    """
    risk = validate_risk(risk)
    if mode != "legacy" and mode not in PROFILES:
        raise ValueError("不支持的评估模式")
    metadata = {"mode": "legacy", "mode_label": "原版综合", "warnings": [],
                "atr_period": "5分钟", "min_score": MIN_SCORE, "min_gap": MIN_GAP}
    missing = []
    profile = None
    if mode != "legacy":
        now_ms = int(time.time() * 1000) if now_ms is None else now_ms
        profile, prepared, missing, metadata = prepare(mode, klines, quote, instrument, now_ms)
        # 角色直接引用已完成的柱和真实标签。旧接口仍使用原版三个周期。
        trend, confirm, execution = (profile[k] for k in ("trend", "confirm", "execution"))
        daily, h60, m5 = prepared[trend], prepared[confirm], prepared[execution]
    else:
        trend, confirm, execution = PERIOD_DAILY, PERIOD_H60, PERIOD_M5
        daily, h60, m5 = ([bar for bar in klines.get(period, []) if bar.get("close") is not None]
                          for period in (trend, confirm, execution))
    last = float(quote.get("last") or 0)

    if not math.isfinite(last) or last <= 0 or missing or len(m5) < 30 or len(h60) < 30 or len(daily) < 30:
        return {
            **metadata,
            "pending": False,
            "direction": SIGNAL_FLAT, "direction_en": "FLAT",
            "score_long": 0, "score_short": 0, "score": 0,
            "entry": last if last > 0 else None,
            "stop": None, "target1": None, "target2": None, "target_points": None,
            "risk_amount": None, "risk_percent": None, "contracts": None,
            "multiplier": instrument.volume_multiple, "tick_size": instrument.price_tick,
            "rationale": ["历史K线或实时行情不足，暂不评估"] + missing, "data_ok": False,
        }

    windows = (10, 20) if mode in ("medium", "long") else (20, 60)
    trend_long, trend_short, trend_notes = _trend_factor(
        daily, h60, windows, LABELS[trend], LABELS[confirm])
    momentum_long, momentum_short, momentum_notes = _momentum_factor(m5, h60, LABELS[execution], LABELS[confirm])
    volume_quote = quote
    if profile:
        # 仅使用已收盘执行柱。20 段净位移与总路程的比值描述行情状态，
        # 不改变任何因子分值，亦不参与手数和止损计算。
        closes = _closes(m5[-21:])
        movement = sum(abs(a-b) for a, b in zip(closes, closes[1:]))
        displacement = abs(closes[-1]-closes[0])
        metadata["market_state"] = dict(
            label="趋势" if displacement > .35*movement else "震荡",
            efficiency=displacement/movement if movement else 0., period=LABELS[execution])

        # 合约目录可能将品种缩写转成小写。用交易所和完整品种名匹配，
        # 未入样的品种只展示总体统计，绝不套用相近代码。
        sample = HISTORY[mode]
        product_id = instrument.product_id or instrument.instrument_id.rstrip("0123456789")
        product = f"{instrument.exchange}.{product_id}"
        groups = sample["by_product"]
        key = next((k for k in groups if k.lower() == product.lower()), product)
        metadata["validation"] = dict(start=sample["start"], end=sample["end"], products=len(groups),
                                      overall=sample["overall"], product=key, local=groups.get(key))

        # Align price/OI comparisons with this horizon's completed execution bars.
        volume_quote = {"last": m5[-1]["close"], "pre_close": m5[-2]["close"],
                        "open_interest": m5[-1].get("open_interest"),
                        "pre_open_interest": m5[-2].get("open_interest")}
    volume_long, volume_short, volume_notes = _volume_oi_factor(
        m5, m5 if profile else daily, volume_quote, LABELS[execution],
        LABELS[execution] + "最近一根" if profile else "当日")
    atr_value = atr(_highs(m5), _lows(m5), _closes(m5))
    risk_long, risk_short, risk_notes = _risk_factor(m5, daily, quote, atr_value)

    score_long = round(trend_long + momentum_long + volume_long + risk_long, 1)
    score_short = round(trend_short + momentum_short + volume_short + risk_short, 1)
    rationale = trend_notes + momentum_notes + volume_notes + risk_notes
    metadata["factors"] = [
        {"label": label, "long": bull, "short": bear, "max": cap}
        for label, bull, bear, cap in (
            ("趋势", trend_long, trend_short, 40), ("动量", momentum_long, momentum_short, 25),
            ("量仓", volume_long, volume_short, 20), ("风险", risk_long, risk_short, 15))
    ]
    metadata["atr"] = atr_value

    direction = SIGNAL_FLAT
    direction_en = "FLAT"
    min_score, min_gap = metadata["min_score"], metadata["min_gap"]
    stop_atr = profile["stop_atr"] if profile else 1.5
    target1_r, target2_r = (profile["target1_r"], profile["target2_r"]) if profile else (1.5, 3.0)
    if score_long >= min_score and score_long - score_short >= min_gap:
        direction, direction_en = SIGNAL_LONG, "LONG"
    elif score_short >= min_score and score_short - score_long >= min_gap:
        direction, direction_en = SIGNAL_SHORT, "SHORT"

    tick = float(instrument.price_tick or 0)
    multiplier = int(instrument.volume_multiple or 0)
    valid_contract = math.isfinite(tick) and tick > 0 and multiplier > 0
    if not valid_contract:
        metadata["warnings"].append("合约最小变动价位或乘数缺失，无法计算止损和手数。")
    # 价格与金额在运算前转换，避免 100 - 99.99 被算成略大于 0.01。
    # 整跳止损向外取整，目标按实际止损距离计算，金额只在返回时转为 JSON 数值。
    equity = Decimal(str(risk.account_equity))
    budget = min(Decimal(str(risk.max_loss_per_trade)), equity * Decimal(str(risk.risk_percent)) / 100)
    entry = last
    stop = target1 = target2 = target_points = None
    contracts = risk_amount = one_lot_risk = None
    blocked = None
    if profile:
        if not metadata["quote_fresh"]:
            blocked = "行情过期或缺失"
        elif metadata["stale_periods"]:
            blocked = "、".join(metadata["stale_periods"]) + "K线滞后"
        elif metadata["session"]["status"] == "outside":
            blocked = "非交易时段"
    if instrument.expired or (profile and metadata["expire_rest_days"] == 0):
        blocked = "已到期或临近到期"
        metadata["warnings"].append("合约已到期或临近到期不足一天，不提供开仓手数。")
    if not valid_contract:
        blocked = "合约参数缺失"
    metadata["blocked_reason"] = blocked
    if direction != SIGNAL_FLAT and valid_contract:
        price, step = Decimal(str(entry)), Decimal(str(tick))
        # ATR 来自浮点递推，只消除远小于一跳的舍入噪声。
        atr_ticks = (atr_value or tick * 2) / tick
        distance = Decimal(str(max(round(atr_ticks * stop_atr, 10), 2))) * step
        sign = 1 if direction == SIGNAL_LONG else -1
        stop = _round_tick(price - sign * distance, tick, upward=sign < 0)
        actual = abs(price - Decimal(str(stop)))
        target1, target2 = (
            _round_tick(price + sign * actual * Decimal(str(r)), tick, upward=sign > 0)
            for r in (target1_r, target2_r)
        )
        target_points = float(abs(Decimal(str(target2)) - price))
        per_lot = actual * multiplier
        one_lot_risk = float(per_lot)
        if not blocked:
            contracts = min(int(risk.max_contracts), int(budget // per_lot))
            risk_amount = per_lot * contracts
            if not contracts:
                metadata["warnings"].append("一手预计止损金额已超过本档风险上限，不宜开仓。")

    return {
        **metadata,
        "pending": False,
        "direction": direction,
        "direction_en": direction_en,
        "score_long": score_long,
        "score_short": score_short,
        "score": max(score_long, score_short),
        "entry": entry,
        "stop": stop,
        "target1": target1,
        "target2": target2,
        "target_points": target_points,
        "risk_amount": float(risk_amount) if risk_amount is not None else None,
        "risk_percent": float(round(risk_amount / equity * 100, 2)) if risk_amount is not None else None,
        "risk_budget": float(budget),
        "one_lot_risk": one_lot_risk,
        "contracts": contracts,
        "multiplier": multiplier,
        "tick_size": tick,
        "rationale": rationale,
        "data_ok": True,
    }
