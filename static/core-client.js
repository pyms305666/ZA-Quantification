/* ZA量化 双端共享前端内核（桌面 Web / Electron / Android WebView 共用） */
"use strict";

window.ZAQuantCore = (() => {
  const COLORS = {
    up: "#ef5350",
    down: "#26a69a",
    amber: "#e0a93c",
    cyan: "#4db6e6",
    muted: "#8b96a3",
    text: "#e8edf2",
    accent: "#275e52",
  };

  const PERIODS = [
    { p: 60, short: "1分", label: "1分钟" },
    { p: 300, short: "5分", label: "5分钟" },
    { p: 900, short: "15分", label: "15分钟" },
    { p: 1800, short: "30分", label: "30分钟" },
    { p: 3600, short: "60分", label: "60分钟" },
    { p: 86400, short: "日线", label: "日线" },
  ];

  const EXCHANGES = [
    { id: "", label: "全部" },
    { id: "SHFE", label: "上期" },
    { id: "DCE", label: "大商" },
    { id: "CZCE", label: "郑商" },
    { id: "CFFEX", label: "中金" },
    { id: "INE", label: "能源" },
    { id: "GFEX", label: "广期" },
  ];

  const SECTOR_MAP = {
    // 黑色
    rb: "黑色", hc: "黑色", i: "黑色", j: "黑色", jm: "黑色", sf: "黑色", sm: "黑色", ss: "黑色", wr: "黑色",
    // 贵金属
    au: "贵金属", ag: "贵金属",
    // 有色 & 新能源金属
    cu: "有色", al: "有色", zn: "有色", pb: "有色", ni: "有色", sn: "有色", ao: "有色", bc: "有色",
    si: "有色", lc: "有色", ps: "有色",
    // 能源化工
    sc: "化工", fu: "化工", lu: "化工", bu: "化工", ru: "化工", nr: "化工", br: "化工", sp: "化工",
    l: "化工", v: "化工", pp: "化工", eb: "化工", eg: "化工", pg: "化工", bz: "化工",
    ta: "化工", ma: "化工", fg: "化工", sa: "化工", sh: "化工", pf: "化工", px: "化工", ur: "化工", pr: "化工",
    // 农产品
    m: "农产品", y: "农产品", p: "农产品", a: "农产品", b: "农产品", c: "农产品", cs: "农产品", jd: "农产品", lh: "农产品",
    sr: "农产品", cf: "农产品", oi: "农产品", rm: "农产品", ap: "农产品", cj: "农产品", pk: "农产品", cy: "农产品",
    // 金融
    if: "金融", ih: "金融", ic: "金融", im: "金融", t: "金融", tf: "金融", ts: "金融", tl: "金融",
  };

  const LEGACY_DEFAULTS = ["SHFE.rb2610", "SHFE.au2612", "DCE.m2609"];

  function escapeHTML(text) {
    return String(text ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  async function fetchJSON(url, options, timeoutMs = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { ...(options || {}), signal: controller.signal });
      const body = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(body.detail || `HTTP ${resp.status}`);
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchWatchlist() {
    return fetchJSON("/api/v1/watchlist", null, 15000);
  }

  async function addWatchlist(symbol) {
    return fetchJSON("/api/v1/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol }),
    }, 15000);
  }

  async function removeWatchlist(symbol) {
    return fetchJSON(`/api/v1/watchlist/${encodeURIComponent(symbol)}`, {
      method: "DELETE",
    }, 15000);
  }

  async function replaceWatchlist(symbols) {
    return fetchJSON("/api/v1/watchlist", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbols }),
    }, 15000);
  }

  function productOf(symbol) {
    const inst = String(symbol || "").split(".")[1] || String(symbol || "");
    const m = inst.match(/^([a-zA-Z]+)/);
    return m ? m[1].toLowerCase() : "";
  }

  function sectorOf(symbol) {
    return SECTOR_MAP[productOf(symbol)] || "其他";
  }

  function getDigits(symbol, instruments) {
    const list = instruments || [];
    const item = list.find((i) => i.symbol === symbol);
    if (!item || item.price_tick == null) return 2;
    const num = Number(item.price_tick);
    if (!Number.isFinite(num) || num <= 0) return 2;
    const s = num.toFixed(6).replace(/0+$/, "");
    const dot = s.indexOf(".");
    return dot >= 0 ? s.length - dot - 1 : 0;
  }

  function refPrice(quote) {
    if (!quote) return null;
    if (typeof quote.pre_settlement === "number" && Number.isFinite(quote.pre_settlement) && quote.pre_settlement > 0) {
      return quote.pre_settlement;
    }
    if (typeof quote.pre_close === "number" && Number.isFinite(quote.pre_close) && quote.pre_close > 0) {
      return quote.pre_close;
    }
    return null;
  }

  function fmtPrice(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--";
    const d = Math.max(0, Math.min(6, digits ?? 2));
    return Number(v).toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  function fmtVol(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--";
    return Math.round(Number(v)).toLocaleString("zh-CN");
  }

  function fmtSigned(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--";
    const n = Number(v);
    return `${n >= 0 ? "+" : ""}${n.toFixed(Math.max(0, digits))}`;
  }

  function colorClass(v, ref) {
    if (v == null || ref == null || !Number.isFinite(Number(v)) || !Number.isFinite(Number(ref))) return "";
    if (Number(v) > Number(ref)) return "up";
    if (Number(v) < Number(ref)) return "down";
    return "muted";
  }

  function colorHex(v, ref) {
    const cls = colorClass(v, ref);
    return cls === "up" ? COLORS.up : cls === "down" ? COLORS.down : COLORS.muted;
  }

  function fmtTime(ms, period) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    if (period >= 86400) return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtDateTime(ms) {
    if (!ms) return "--";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /* ---- 技术指标计算 ---- */
  function calcMA(values, period) {
    const out = new Array(values.length).fill(null);
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= period) sum -= values[i - period];
      if (i >= period - 1) out[i] = +(sum / period).toFixed(4);
    }
    return out;
  }

  function calcMACD(closes) {
    // 对齐 Python 的 12/26/9 初值和预热长度。只在显示时舍入。
    const dif = Array(closes.length).fill(null);
    const dea = dif.slice(), hist = dif.slice();
    if (closes.length < 35) return { dif, dea, hist };
    const sum = (a, b) => a + b;
    let fast = closes.slice(14, 26).reduce(sum, 0) / 12;
    let slow = closes.slice(0, 26).reduce(sum, 0) / 26;
    let signal = fast - slow;
    for (let i = 26; i < closes.length; i++) {
      fast += (closes[i] - fast) * (2 / 13);
      slow += (closes[i] - slow) * (2 / 27);
      const delta = fast - slow;
      if (i < 34) {
        signal += delta;
        continue;
      }
      if (i === 34) signal /= 9;
      signal += (delta - signal) * 0.2;
      dif[i] = delta;
      dea[i] = signal;
      hist[i] = (delta - signal) * 2;
    }
    return { dif, dea, hist };
  }

  function calcRSI(closes, period = 14) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= period) return out;
    let avgGain = 0, avgLoss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) avgGain += diff;
      else avgLoss -= diff;
    }
    avgGain /= period;
    avgLoss /= period;
    out[period] = avgLoss === 0 ? (avgGain ? 100 : 50) : +(100 - 100 / (1 + avgGain / avgLoss)).toFixed(2);
    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = avgLoss === 0 ? (avgGain ? 100 : 50) : +(100 - 100 / (1 + avgGain / avgLoss)).toFixed(2);
    }
    return out;
  }

  function calcKDJ(highs, lows, closes, n = 9) {
    const kArr = Array(Math.min(n - 1, closes.length)).fill(null);
    const dArr = kArr.slice(), jArr = kArr.slice();
    let k = 50, d = 50;
    for (let i = n - 1; i < closes.length; i++) {
      const start = i - n + 1;
      let hh = highs[start], ll = lows[start];
      for (let m = start + 1; m <= i; m++) {
        if (highs[m] > hh) hh = highs[m];
        if (lows[m] < ll) ll = lows[m];
      }
      const rsv = hh === ll ? 50 : ((closes[i] - ll) / (hh - ll)) * 100;
      k = (2 / 3) * k + (1 / 3) * rsv;
      d = (2 / 3) * d + (1 / 3) * k;
      const j = 3 * k - 2 * d;
      kArr.push(+k.toFixed(2));
      dArr.push(+d.toFixed(2));
      jArr.push(+j.toFixed(2));
    }
    return { k: kArr, d: dArr, j: jArr };
  }

  /**
   * 将实时行情 tick 轻量化合并进最后一根 K 线，避免高频全量重拉历史 K 线。
   * 返回 true 表示最后一条 K 线数值有更新。
   */
  function mergeLiveQuoteIntoKline(bars, quote, periodSec) {
    if (!Array.isArray(bars) || !bars.length || !quote || typeof quote.last !== "number") return false;
    const lastBar = bars[bars.length - 1];
    const price = quote.last;
    if (!Number.isFinite(price)) return false;
    const barEnd = lastBar.datetime + periodSec * 1000;
    // 只有当前分钟柱允许原地更新。日线用交易日标记，跨夜边界交由行情源确定。
    if (!Number.isFinite(quote.timestamp) || periodSec >= 86400 ||
        quote.timestamp < lastBar.datetime || quote.timestamp >= barEnd) return false;
    let changed = false;
    if (lastBar.close !== price) { lastBar.close = price; changed = true; }
    if (price > lastBar.high) { lastBar.high = price; changed = true; }
    if (price < lastBar.low) { lastBar.low = price; changed = true; }
    if (typeof quote.open_interest === "number" && lastBar.open_interest !== quote.open_interest) {
      lastBar.open_interest = quote.open_interest;
      changed = true;
    }
    return changed;
  }

  function liveChartUpdater(state, reload, render) {
    let lastBoundary = "";
    let scheduled = false;
    return (quote) => {
      // Android WebView 83 没有 Array.at，直接按索引读取最后一根。
      const bar = state.kline[state.kline.length - 1];
      if (!bar || state.period >= 86400) return;
      if (quote.timestamp >= bar.datetime + state.period * 1000) {
        const boundary = [state.symbol, state.period, bar.datetime].join("/");
        if (lastBoundary !== boundary) {
          lastBoundary = boundary;
          reload();
        }
        return;
      }
      // 逐笔合并最高最低价，同一画面帧只重绘一次。
      if (!mergeLiveQuoteIntoKline(state.kline, quote, state.period) || scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        render();
      });
    };
  }

  function isLegacyDefaultList(list) {
    if (!Array.isArray(list) || !list.length) return true;
    if (list.length !== LEGACY_DEFAULTS.length) return false;
    return list.every((s, idx) => s === LEGACY_DEFAULTS[idx]);
  }

  /**
   * 完整合约目录加载完成后，自动将自选列表中已过期/退市的旧月合约平滑展期到同品种最近活跃合约。
   * 例如 SHFE.rb2610 -> SHFE.rb2701，DCE.eb2609 -> DCE.eb2701，并自动去重。
   */
  function rolloverExpiredWatchlist(watchlist, activeInstruments, fallbackDefaults = []) {
    if (!Array.isArray(activeInstruments) || activeInstruments.length < 20) {
      return { list: watchlist, changed: false, rolled: [] };
    }
    const activeSet = new Set(activeInstruments.map((x) => x.symbol));
    const byProd = new Map();
    for (const it of activeInstruments) {
      const p = productOf(it.symbol);
      if (!p) continue;
      if (!byProd.has(p)) byProd.set(p, []);
      byProd.get(p).push(it);
    }
    for (const arr of byProd.values()) {
      arr.sort((a, b) => {
        const da = a.expire_rest_days != null ? a.expire_rest_days : 9999;
        const db = b.expire_rest_days != null ? b.expire_rest_days : 9999;
        return da - db || a.symbol.localeCompare(b.symbol);
      });
    }
    const next = [];
    const seen = new Set();
    const rolled = [];
    let changed = false;
    for (const sym of (watchlist || [])) {
      if (activeSet.has(sym)) {
        if (!seen.has(sym)) { seen.add(sym); next.push(sym); }
        continue;
      }
      changed = true;
      const p = productOf(sym);
      const candidates = byProd.get(p) || [];
      // 优先挑剩余天数 > 15 天的近期主力，避开临近交割
      const target = candidates.find((c) => c.expire_rest_days == null || c.expire_rest_days > 15) || candidates[0];
      if (target && !seen.has(target.symbol)) {
        seen.add(target.symbol);
        next.push(target.symbol);
        rolled.push([sym, target.symbol]);
      }
    }
    if (!next.length && Array.isArray(fallbackDefaults) && fallbackDefaults.length) {
      changed = true;
      for (const s of fallbackDefaults.slice(0, 3)) {
        if (!seen.has(s)) { seen.add(s); next.push(s); }
      }
    }
    return { list: next, changed, rolled };
  }

  /**
   * 交易时段判断（用于时钟提示与按需轮询节流）。
   */
  function getTradingSessionInfo(d = new Date()) {
    const day = d.getDay();
    const mins = d.getHours() * 60 + d.getMinutes();
    if (day === 0) return { label: "休市", active: false };
    if (day === 6) {
      if (mins <= 150) return { label: "夜盘", active: true };
      return { label: "休市", active: false };
    }
    if ((mins >= 540 && mins <= 615) || (mins >= 630 && mins <= 690) || (mins >= 810 && mins <= 900)) {
      return { label: "日盘", active: true };
    }
    if (mins >= 1260 || mins <= 150) {
      if (day === 1 && mins <= 150) return { label: "休市", active: false };
      return { label: "夜盘", active: true };
    }
    if (mins < 540) return { label: "盘前", active: false };
    if (mins > 615 && mins < 630) return { label: "中歇", active: false };
    if (mins > 690 && mins < 810) return { label: "午休", active: false };
    if (mins > 900 && mins < 1260) return { label: "盘后", active: false };
    return { label: "休市", active: false };
  }

  /**
   * 统一 WebSocket 管理器：指数退避重连 + 心跳 + 订阅重试 + 延迟统计。
   */
  class MarketWS {
    constructor(handlers = {}) {
      this.handlers = handlers;
      this.ws = null;
      this.backoff = 1000;
      this.reconnectTimer = null;
      this.pingTimer = null;
      this.subRetryTimer = null;
      this.subRetryCount = 0;
      this.desiredSymbols = [];
      this.previewSymbol = "";
      this.latency = { count: 0, sum: 0, max: 0, last: null };
      this._boundVis = () => {
        if (document.visibilityState === "visible" && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
          this.backoff = 1000;
          this.connect();
        }
      };
      document.addEventListener("visibilitychange", this._boundVis);
    }

    get isOpen() {
      return !!(this.ws && this.ws.readyState === WebSocket.OPEN);
    }

    connect() {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      clearTimeout(this.reconnectTimer);
      if (this.ws) {
        try { this.ws.onclose = null; this.ws.close(); } catch {}
      }
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${location.host}/ws/market`);
      this.ws = ws;
      this._notifyState("connecting");

      ws.onopen = () => {
        this.backoff = 1000;
        this.subRetryCount = 0;
        this._notifyState("open");
        this._startPing();
        if (this.desiredSymbols.length) {
          this._send({ action: "subscribe", symbols: this.desiredSymbols });
        }
        if (this.previewSymbol) {
          this._send({ action: "view", symbol: this.previewSymbol });
        }
      };

      ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.type === "quote" || msg.type === "quote_snapshot") {
          let latMs = null;
          if (msg.ts) {
            latMs = Math.max(0, Date.now() / 1000 - msg.ts) * 1000;
            this.latency.count += 1;
            this.latency.sum += latMs;
            this.latency.max = Math.max(this.latency.max, latMs);
            this.latency.last = latMs;
          }
          if (this.handlers.onQuote) this.handlers.onQuote(msg.symbol, msg.data, msg.type, latMs);
        } else if (msg.type === "subscribed") {
          if (msg.failed && msg.failed.length) this._scheduleSubRetry();
          else this.subRetryCount = 0;
          if (this.handlers.onSubscribed) this.handlers.onSubscribed(msg);
        } else if (msg.type === "hello") {
          this._notifyState("open");
          if (this.handlers.onHello) this.handlers.onHello(msg);
        }
      };

      ws.onclose = () => {
        this._stopPing();
        this._notifyState("closed");
        const delay = this.backoff;
        this.backoff = Math.min(15000, this.backoff * 2);
        this.reconnectTimer = setTimeout(() => {
          if (document.visibilityState !== "hidden") this.connect();
        }, delay);
      };

      ws.onerror = () => {
        try { ws.close(); } catch {}
      };
    }

    subscribe(symbols) {
      const unique = [...new Set((symbols || []).filter(Boolean))];
      this.desiredSymbols = unique;
      if (unique.length && this.isOpen) {
        this._send({ action: "subscribe", symbols: unique });
      }
    }

    unsubscribe(symbols) {
      const list = (symbols || []).filter(Boolean);
      if (!list.length) return;
      this.desiredSymbols = this.desiredSymbols.filter((s) => !list.includes(s));
      if (this.isOpen) {
        this._send({ action: "unsubscribe", symbols: list });
      }
    }

    view(symbol) {
      this.previewSymbol = symbol ? String(symbol) : "";
      if (this.isOpen) {
        this._send({ action: "view", symbol: this.previewSymbol });
      }
    }

    forceReconnect() {
      if (this.isOpen) {
        this._send({ action: "reconnect" });
      } else {
        this.backoff = 1000;
        this.connect();
      }
    }

    _send(obj) {
      if (this.isOpen) {
        try { this.ws.send(JSON.stringify(obj)); } catch {}
      }
    }

    _scheduleSubRetry() {
      clearTimeout(this.subRetryTimer);
      this.subRetryCount += 1;
      if (this.subRetryCount > 6) { this.subRetryCount = 0; return; }
      const delay = Math.min(5000, 1000 * Math.pow(2, this.subRetryCount - 1));
      this.subRetryTimer = setTimeout(() => {
        if (this.desiredSymbols.length && this.isOpen) {
          this._send({ action: "subscribe", symbols: this.desiredSymbols });
        }
      }, delay);
    }

    _startPing() {
      this._stopPing();
      this.pingTimer = setInterval(() => {
        if (this.isOpen) this._send({ action: "ping" });
      }, 25000);
    }

    _stopPing() {
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    }

    _notifyState(stateName) {
      if (this.handlers.onStateChange) this.handlers.onStateChange(stateName);
    }
  }

  return {
    COLORS,
    PERIODS,
    EXCHANGES,
    LEGACY_DEFAULTS,
    escapeHTML,
    fetchJSON,
    fetchWatchlist,
    addWatchlist,
    removeWatchlist,
    replaceWatchlist,
    productOf,
    sectorOf,
    getDigits,
    refPrice,
    fmtPrice,
    fmtVol,
    fmtSigned,
    colorClass,
    colorHex,
    fmtTime,
    fmtDateTime,
    calcMA,
    calcMACD,
    calcRSI,
    calcKDJ,
    mergeLiveQuoteIntoKline,
    liveChartUpdater,
    isLegacyDefaultList,
    rolloverExpiredWatchlist,
    getTradingSessionInfo,
    MarketWS,
  };
})();
