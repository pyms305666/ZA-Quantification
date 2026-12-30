/* ZA量化 桌面端主逻辑 · 基于共享内核 ZAQuantCore */
"use strict";

const Core = window.ZAQuantCore;
const COLORS = Core.COLORS;
const $ = (id) => document.getElementById(id);

const savedPeriod = Number(localStorage.getItem("desktopPeriod"));
const state = {
  symbol: "",
  period: Core.PERIODS.some((x) => x.p === savedPeriod) ? savedPeriod : 300,
  subIndicator: localStorage.getItem("desktopSubInd") || "macd", // macd | kdj | rsi
  showPlanLines: localStorage.getItem("showPlanLines") !== "0",
  kline: [],
  klineReq: 0,
  quote: null,
  quotes: {}, // symbol -> quote cache
  prevPrice: {}, // symbol -> previous last price for flash animation
  decision: null,
  decisionReq: 0,
  instruments: [],
  allInstruments: [],
  watchlistMeta: {}, // symbol -> instrument dict from /api/v1/watchlist
  exchange: "",
  sector: "",
  watchlist: [],
  kbIndex: -1,
  instPoll: null,
  wsClient: null,
  catalogComplete: false,
  lastFuturesCount: 0,
};

/* ---------------- 合约列表 & 实时自选 ---------------- */
let searchTimer = null;
let searchSeq = 0;

function filteredInstruments() {
  const kw = $("search") ? $("search").value.trim() : "";
  if (kw || !state.sector) return state.instruments;
  return state.instruments.filter((it) => Core.sectorOf(it.symbol) === state.sector);
}

function resetDesktopFilterChips() {
  if (state.exchange) {
    state.exchange = "";
    document.querySelectorAll("#exchange-tabs button").forEach((b) =>
      b.classList.toggle("active", !b.dataset.ex));
  }
  if (state.sector) {
    state.sector = "";
    document.querySelectorAll("#sector-tabs button").forEach((b) =>
      b.classList.toggle("active", !b.dataset.sector));
  }
}

function getInstrument(symbol) {
  if (!symbol) return null;
  return state.allInstruments.find((i) => i.symbol === symbol)
    || state.instruments.find((i) => i.symbol === symbol)
    || state.watchlistMeta[symbol]
    || null;
}

function getDigits(symbol) {
  const inst = getInstrument(symbol);
  if (inst && inst.price_tick != null) {
    return Core.getDigits(symbol, [inst]);
  }
  return Core.getDigits(symbol, state.allInstruments.length ? state.allInstruments : state.instruments);
}

function syncSubscriptions() {
  if (!state.wsClient) return;
  state.wsClient.subscribe(state.watchlist);
  state.wsClient.view(state.symbol);
}

async function loadWatchlistFromServer() {
  try {
    const data = await Core.fetchWatchlist();
    state.watchlist = Array.isArray(data.symbols) ? data.symbols : [];
    for (const item of (data.items || [])) {
      if (item.instrument) state.watchlistMeta[item.symbol] = item.instrument;
      if (item.quote) state.quotes[item.symbol] = item.quote;
    }
    const saved = localStorage.getItem("desktopSymbol") || "";
    if (saved && state.watchlist.includes(saved)) {
      state.symbol = saved;
    } else if (state.watchlist.length) {
      state.symbol = state.watchlist[0];
    } else {
      state.symbol = "";
    }
    state.quote = state.symbol ? (state.quotes[state.symbol] || null) : null;
  } catch {
    state.watchlist = [];
    state.symbol = "";
  }
  renderWatchlist();
  updateSymbolMeta();
  renderQuoteBar();
  renderDepth();
  $("st-symbol").textContent = state.symbol ? `合约：${state.symbol}` : "合约：未选择";
}

async function loadInstruments(forceRefresh = false) {
  const seq = ++searchSeq;
  try {
    const keyword = $("search").value.trim();
    const params = new URLSearchParams();
    if (keyword) params.set("keyword", keyword);
    if (!keyword && state.exchange) params.set("exchange", state.exchange);
    if (forceRefresh) params.set("refresh", "true");
    if (forceRefresh) $("inst-count").textContent = "天勤同步中…";
    const url = `/api/v1/instruments${params.toString() ? `?${params}` : ""}`;
    const data = await Core.fetchJSON(url);
    if (seq !== searchSeq) return;
    state.instruments = data.items || [];
    if (!keyword && !state.exchange && state.instruments.length) {
      state.allInstruments = state.instruments;
    }
    state.kbIndex = -1;
    renderContractList();
    renderWatchlist();
    updateSymbolMeta();
  } catch (e) {
    if (seq !== searchSeq) return;
    $("inst-count").textContent = `加载中，5秒后重试`;
    clearTimeout(state.instPoll);
    state.instPoll = setTimeout(() => loadInstruments(false), 5000);
  }
}

function renderContractList() {
  const list = $("contract-list");
  const items = filteredInstruments();
  const keyword = $("search").value.trim();
  $("inst-count").textContent = keyword ? `匹配 ${items.length} 个` : `共 ${items.length} 个`;
  if (!items.length) {
    list.innerHTML = `<div class="contract-empty">${
      keyword
        ? `未找到“${Core.escapeHTML(keyword)}”相关合约<br>支持中文、拼音缩写（如 lwg / hj / dp）或完整代码（如 rb2705）`
        : "天勤合约加载中…"
    }</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  items.forEach((item, idx) => {
    const row = document.createElement("div");
    const isFav = state.watchlist.includes(item.symbol);
    row.className = "contract-item"
      + (item.symbol === state.symbol ? " active" : "")
      + (idx === state.kbIndex ? " kb-focus" : "");
    row.dataset.symbol = item.symbol;
    const pyHint = item.py_wh ? ` · 拼音 ${item.py_wh}` : "";
    const restHint = item.expire_rest_days != null ? ` · 剩 ${item.expire_rest_days}天` : "";
    row.title = `${item.symbol}${pyHint} · 乘数 ${item.volume_multiple ?? "-"} · 变动 ${item.price_tick ?? "-"}${restHint}`;
    row.innerHTML = `<span class="c-name">${Core.escapeHTML(item.name || item.instrument_id)}</span>`
      + `<span class="c-code num">${Core.escapeHTML(item.instrument_id)}</span>`
      + `<button type="button" class="c-star ${isFav ? "on" : ""}" title="${isFav ? "取消自选（停止本地维持）" : "加入自选（本地持久化维持）"}">${isFav ? "★" : "☆"}</button>`;
    row.addEventListener("click", (e) => {
      if (e.target.closest(".c-star")) {
        e.stopPropagation();
        toggleWatchSymbol(item.symbol, item);
        return;
      }
      switchSymbol(item.symbol, item);
    });
    frag.appendChild(row);
  });
  list.replaceChildren(frag);
}

function renderWatchlist() {
  const box = $("watchlist");
  const cleanList = state.watchlist.filter((c) => !c.toUpperCase().startsWith("KQD."));
  $("watch-count").textContent = `${cleanList.length}`;
  if (!cleanList.length) {
    box.innerHTML = '<div class="wl-empty">暂无自选合约　打开合约目录，点击 ☆ 加入自选</div>';
    updateFavButton();
    return;
  }
  const previous = box.querySelector(".active")?.dataset.sym;
  const frag = document.createDocumentFragment();
  for (const code of cleanList) {
    const inst = getInstrument(code);
    const q = state.quotes[code];
    const digits = getDigits(code);
    const ref = Core.refPrice(q);
    const cls = q ? Core.colorClass(q.last, ref) : "muted";
    const pct = q && ref ? ((q.last - ref) / ref * 100) : null;

    const row = document.createElement("div");
    row.className = "wl-row" + (code === state.symbol ? " active" : "");
    row.dataset.sym = code;
    row.innerHTML = `
      <div class="wl-l">
        <div class="wl-nm">${Core.escapeHTML(inst ? (inst.name || inst.instrument_id) : (code.split(".")[1] || code))}</div>
        <div class="wl-cd num">${Core.escapeHTML(code)}</div>
      </div>
      <div class="wl-r num">
        <div class="wl-p ${cls}" data-role="price">${q ? Core.fmtPrice(q.last, digits) : "--"}</div>
        <div class="wl-c ${cls}" data-role="pct">${pct != null ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "--"}</div>
      </div>
      <button type="button" class="wl-del" title="取消自选（停止维持）">×</button>`;
    row.addEventListener("click", (e) => {
      if (e.target.closest(".wl-del")) {
        e.stopPropagation();
        removeWatchSymbol(code);
        return;
      }
      switchSymbol(code);
    });
    frag.appendChild(row);
  }
  box.replaceChildren(frag);
  // 恢复上次查看的合约时，让横向列表滚动到对应位置。
  if (previous !== state.symbol) {
    box.querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  updateFavButton();
}

function updateWatchRow(symbol, q) {
  const row = $("watchlist").querySelector(`.wl-row[data-sym="${CSS.escape(symbol)}"]`);
  if (!row || !q) return;
  const digits = getDigits(symbol);
  const ref = Core.refPrice(q);
  const cls = Core.colorClass(q.last, ref);
  const pct = ref ? ((q.last - ref) / ref * 100) : null;
  const pEl = row.querySelector('[data-role="price"]');
  const cEl = row.querySelector('[data-role="pct"]');
  if (pEl) { pEl.textContent = Core.fmtPrice(q.last, digits); pEl.className = `wl-p ${cls}`; }
  if (cEl) { cEl.textContent = pct != null ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "--"; cEl.className = `wl-c ${cls}`; }
  const prev = state.prevPrice[symbol];
  if (prev != null && q.last !== prev) {
    const fCls = q.last > prev ? "flash-up" : "flash-down";
    row.classList.remove("flash-up", "flash-down");
    void row.offsetWidth;
    row.classList.add(fCls);
    setTimeout(() => row.classList.remove(fCls), 260);
  }
}

function updateFavButton() {
  const btn = $("qb-fav");
  if (!btn) return;
  if (!state.symbol) {
    btn.textContent = "☆";
    btn.classList.remove("active");
    btn.disabled = true;
    btn.title = "请先选择合约";
    return;
  }
  btn.disabled = false;
  const isFav = state.watchlist.includes(state.symbol);
  btn.textContent = isFav ? "★" : "☆";
  btn.classList.toggle("active", isFav);
  btn.title = isFav ? "取消自选并停止维持（快捷键 F）" : "加入自选并持久化维持（快捷键 F）";
}

function clearActiveSymbolView() {
  state.symbol = "";
  state.quote = null;
  state.decision = null;
  state.kline = [];
  try { localStorage.removeItem("desktopSymbol"); } catch {}
  chart.setOption({ xAxis: timeAxes.map(() => ({ data: [] })), series: [] }, { replaceMerge: ["series"] });
  updateOhlcBar(-1);
  updateSymbolMeta();
  $("st-symbol").textContent = "合约：未选择";
  updateFavButton();
  DecisionControls.renderMeta(null);
  renderQuoteBar();
  renderDepth();
  renderDecision();
  if (state.wsClient) state.wsClient.view("");
}

async function toggleWatchSymbol(symbol, metaItem = null) {
  if (!symbol) return;
  const isFav = state.watchlist.includes(symbol);
  if (isFav) {
    await removeWatchSymbol(symbol);
    return;
  }
  if (metaItem) state.watchlistMeta[symbol] = metaItem;
  try {
    const res = await Core.addWatchlist(symbol);
    const addedSym = res.symbol || symbol;
    if (res.instrument) state.watchlistMeta[addedSym] = res.instrument;
    state.watchlist = Array.isArray(res.symbols) ? res.symbols : [...state.watchlist, addedSym];
    renderWatchlist();
    renderContractList();
    syncSubscriptions();
    if (!state.symbol) {
      switchSymbol(addedSym, res.instrument || metaItem);
    }
  } catch (e) {
    $("chart-hint").textContent = `加入自选失败：${e.message}`;
  }
}

async function removeWatchSymbol(symbol) {
  if (!symbol) return;
  try {
    const res = await Core.removeWatchlist(symbol);
    state.watchlist = Array.isArray(res.symbols)
      ? res.symbols
      : state.watchlist.filter((s) => s !== symbol);
  } catch (e) {
    $("chart-hint").textContent = `取消自选失败：${e.message}`;
    return;
  }
  delete state.quotes[symbol];
  delete state.prevPrice[symbol];
  delete state.watchlistMeta[symbol];
  if (state.wsClient) state.wsClient.subscribe(state.watchlist);
  renderWatchlist();
  renderContractList();
  if (symbol === state.symbol) {
    if (state.watchlist.length) {
      switchSymbol(state.watchlist[0]);
    } else {
      clearActiveSymbolView();
    }
  }
}

function toggleWatch() { if (state.symbol) toggleWatchSymbol(state.symbol); }

function updateSymbolMeta() {
  if (!state.symbol) {
    $("qb-title").textContent = "请搜索并选择合约";
    $("qb-sector").classList.add("hidden");
    $("qb-meta").textContent = "打开合约目录，点击 ☆ 加入自选";
    return;
  }
  const item = getInstrument(state.symbol);
  $("qb-title").textContent = item ? `${item.name || item.instrument_id} (${item.instrument_id})` : state.symbol;
  const secTag = $("qb-sector");
  const sector = (item && item.category) || Core.sectorOf(state.symbol);
  if (sector && sector !== "其他") {
    secTag.textContent = sector;
    secTag.classList.remove("hidden");
  } else {
    secTag.classList.add("hidden");
  }
  if (item) {
    const rest = item.expire_rest_days != null ? ` · 距到期 ${item.expire_rest_days}天` : "";
    const tag = state.watchlist.includes(state.symbol) ? " · 已自选维持" : " · 临时预览（未加星）";
    $("qb-meta").textContent = `${item.symbol} · ${item.exchange} · 乘数 ${item.volume_multiple ?? "-"} · 跳动 ${item.price_tick ?? "-"}${rest}${tag}`;
  } else {
    $("qb-meta").textContent = state.symbol;
  }
}

/* ---------------- 专业图表（右价格轴 + 量仓双轴 + 计划标线 + 副图切换） ---------------- */
const chart = echarts.init($("chart"));

let indicatorFocus = false;
const timeAxes = [0, 1, 2, 3];

// 先扣除价格标注、时间轴和缩放条的固定高度，再按剩余像素分配副图。
// 第四个网格只在放大 MACD 时承载双线，柱图始终在最下方并保留零基线。
function chartLayout() {
  const split = indicatorFocus && state.subIndicator === "macd";
  const gap = indicatorFocus ? 22 : 14;
  const usable = chart.getHeight() - 22 - 46 - gap * (split ? 3 : 2);
  const price = Math.round(usable * (indicatorFocus ? 0.32 : 0.53));
  const volume = Math.round(usable * (indicatorFocus ? 0.25 : 0.20));
  const lines = split ? Math.round((usable - price - volume) / 2) : 0;
  const volumeTop = 22 + price + gap;
  const linesTop = volumeTop + volume + gap;
  const indicatorTop = linesTop + lines + (split ? gap : 0);
  const sides = { left: 64, right: 76 };
  return {
    grid: [
      { ...sides, top: 22, height: price },
      { ...sides, top: volumeTop, height: volume },
      { ...sides, top: indicatorTop, bottom: 46 },
      { ...sides, top: linesTop, height: lines },
    ],
    // 在轴间空隙标明分图含义，避免把两个独立刻度理解为同一个尺度。
    title: [
      { text: "成交量（左）  /  持仓量（右）", top: volumeTop - 19 },
      { text: "DIF  /  DEA", top: linesTop - 19, show: split },
      { text: split ? "MACD 柱 · 零轴" : state.subIndicator.toUpperCase(), top: indicatorTop - 19 },
    ].map(label => ({ show: indicatorFocus, left: 64, padding: 0,
      textStyle: { color: "#c9b4fa", fontWeight: 500, fontSize: 12 }, ...label })),
  };
}
const baseOption = {
  animation: false,
  backgroundColor: "transparent",
  tooltip: {
    trigger: "axis",
    axisPointer: { type: "cross", lineStyle: { color: "#4e5d6e", width: 1 }, crossStyle: { color: "#4e5d6e" }, label: { backgroundColor: "#263140", color: "#e8edf2" } },
    backgroundColor: "rgba(19,24,32,0.95)",
    borderColor: "#2e3948",
    textStyle: { color: "#e8edf2", fontSize: 11.5 },
  },
  axisPointer: { link: [{ xAxisIndex: "all" }] },
  ...chartLayout(),
  xAxis: timeAxes.map((i) => ({
    show: i !== 3,
    type: "category",
    gridIndex: i,
    data: [],
    axisLine: { lineStyle: { color: "#393854" } },
    axisLabel: { show: i === 2, color: "#b3b1cd", fontSize: 10, hideOverlap: true },
    axisTick: { show: false },
    splitLine: { show: i === 0, lineStyle: { color: "#30304b" } },
  })),
  yAxis: [
    // 0: 主图价格轴在右侧（专业期货终端口径，避免右标签被裁）
    {
      scale: true, gridIndex: 0, position: "right",
      axisLabel: { hideOverlap: true, color: "#b3b1cd", fontSize: 10.5 },
      splitLine: { lineStyle: { color: "#30304b" } },
    },
    // 1: 副图1 左侧成交量轴
    {
      gridIndex: 1, position: "left", min: 0, splitNumber: 2,
      max: ({ max }) => max > 0 ? Math.ceil(max * 112 / 100) : 1,
      axisLabel: { hideOverlap: true, color: "#a5a2bf", fontSize: 9.5 },
      splitLine: { show: false },
    },
    // 2: 副图1 右侧持仓量独立轴（彻底解决持仓量压扁成交量柱的问题）
    {
      scale: true, gridIndex: 1, position: "right", splitNumber: 2,
      axisLabel: { hideOverlap: true, color: "#4db6e6", fontSize: 9.5 },
      splitLine: { show: false },
    },
    // 3: 副图2 技术指标轴（MACD/KDJ/RSI）
    {
      scale: true, gridIndex: 2, position: "right", splitNumber: 3,
      // 按窗口内的可见值留边，避免自动整刻度产生大块空白。柱图必须包含零。
      min: ({ min, max }) => state.subIndicator === "macd"
        ? Math.min(0, min) - (max - min) * 0.06 : null,
      max: ({ min, max }) => state.subIndicator === "macd"
        ? Math.max(0, max) + (max - min) * 0.06 : null,
      // 自动留边产生的小数只在刻度上取四位有效数字，保留小数值合约的分辨率。
      axisLabel: { hideOverlap: true, color: "#b3b1cd", fontSize: 10.5,
        formatter: value => String(Number(value.toPrecision(4))) },
      splitLine: { lineStyle: { color: "#30304b" } },
    },
    {
      gridIndex: 3, scale: true, position: "right", splitNumber: 3,
      show: false, axisLabel: { hideOverlap: true, color: "#c9b4fa", fontSize: 11 },
      splitLine: { lineStyle: { color: "#30304b" } },
    },
  ],
  dataZoom: [
    { type: "inside", xAxisIndex: timeAxes, start: 40, end: 100 },
    {
      type: "slider", xAxisIndex: timeAxes, bottom: 5, height: 12,
      borderColor: "#393854", backgroundColor: "#16162a",
      fillerColor: "rgba(201,180,250,0.16)", textStyle: { color: "#b3b1cd", fontSize: 9.5 },
    },
  ],
  series: [],
};

let cachedMA = { ma5: [], ma10: [], ma20: [], ma60: [] };

function updateOhlcBar(index) {
  const k = state.kline;
  if (!k.length) {
    ["oh-time", "oh-o", "oh-h", "oh-l", "oh-c", "oh-v", "oh-oi", "oh-ma5", "oh-ma10", "oh-ma20", "oh-ma60"]
      .forEach((id) => { $(id).textContent = "--"; });
    return;
  }
  const idx = (index == null || index < 0 || index >= k.length) ? k.length - 1 : index;
  const bar = k[idx];
  const digits = getDigits(state.symbol);
  const up = bar.close >= bar.open;
  $("oh-time").textContent = Core.fmtDateTime(bar.datetime);
  $("oh-o").textContent = Core.fmtPrice(bar.open, digits);
  $("oh-h").textContent = Core.fmtPrice(bar.high, digits);
  $("oh-l").textContent = Core.fmtPrice(bar.low, digits);
  $("oh-c").textContent = Core.fmtPrice(bar.close, digits);
  $("oh-c").style.color = up ? COLORS.up : COLORS.down;
  $("oh-v").textContent = Core.fmtVol(bar.volume);
  $("oh-oi").textContent = Core.fmtVol(bar.open_interest);
  $("oh-ma5").textContent = cachedMA.ma5[idx] != null ? Core.fmtPrice(cachedMA.ma5[idx], digits) : "--";
  $("oh-ma10").textContent = cachedMA.ma10[idx] != null ? Core.fmtPrice(cachedMA.ma10[idx], digits) : "--";
  $("oh-ma20").textContent = cachedMA.ma20[idx] != null ? Core.fmtPrice(cachedMA.ma20[idx], digits) : "--";
  $("oh-ma60").textContent = cachedMA.ma60[idx] != null ? Core.fmtPrice(cachedMA.ma60[idx], digits) : "--";
}

function buildPlanMarkLines() {
  const lines = [];
  const digits = getDigits(state.symbol);
  if (state.quote && typeof state.quote.last === "number") {
    lines.push({
      yAxis: state.quote.last,
      lineStyle: { color: COLORS.amber, type: "dashed", width: 1 },
      label: {
        position: "end",
        backgroundColor: COLORS.amber,
        color: "#0c1015",
        padding: [2, 5],
        borderRadius: 3,
        fontSize: 10,
        fontWeight: 700,
        formatter: Core.fmtPrice(state.quote.last, digits),
      },
    });
  }
  const d = state.decision;
  if (state.showPlanLines && d && !d.pending && d.data_ok && !d.blocked_reason && d.contracts > 0) {
    const planSpecs = [
      ["entry", "入场", "#4db6e6", "dotted"],
      ["stop", "止损", "#ff6b6b", "dashed"],
      ["target1", "目标1", "#26a69a", "dashed"],
      ["target2", "目标2", "#52d1a0", "dashed"],
    ];
    for (const [key, title, color, style] of planSpecs) {
      if (typeof d[key] === "number" && Number.isFinite(d[key])) {
        lines.push({
          yAxis: d[key],
          lineStyle: { color, type: style, width: 1.2 },
          label: {
            // 相邻计划价可能仅差几跳，分散到不同横向位置，避免遮挡最新一根 K 线。
            position: { entry: "insideStartTop", stop: "insideMiddleTop",
              target1: "insideEndTop", target2: "insideStartBottom" }[key],
            color,
            backgroundColor: "rgba(12,16,21,0.82)",
            padding: [1, 5],
            borderRadius: 3,
            fontSize: 10,
            formatter: `${title} ${Core.fmtPrice(d[key], digits)}`,
          },
        });
      }
    }
  }
  return lines;
}

function buildSeries() {
  const k = state.kline;
  const closes = k.map((b) => b.close);
  const highs = k.map((b) => b.high);
  const lows = k.map((b) => b.low);
  const ohlc = k.map((b) => [b.open, b.close, b.low, b.high]);
  const dates = k.map((b) => Core.fmtTime(b.datetime, state.period));
  const vols = k.map((b) => ({
    value: b.volume,
    itemStyle: { color: b.close >= b.open ? COLORS.up : COLORS.down, opacity: 0.58 },
  }));
  const ois = k.map((b) => b.open_interest);

  cachedMA = {
    ma5: Core.calcMA(closes, 5),
    ma10: Core.calcMA(closes, 10),
    ma20: Core.calcMA(closes, 20),
    ma60: Core.calcMA(closes, 60),
  };

  const candle = {
    name: "K线", type: "candlestick", xAxisIndex: 0, yAxisIndex: 0, data: ohlc,
    itemStyle: { color: COLORS.up, color0: COLORS.down, borderColor: COLORS.up, borderColor0: COLORS.down },
    markLine: { silent: true, symbol: "none", animation: false, data: buildPlanMarkLines() },
  };
  const series = [
    candle,
    { name: "MA5", type: "line", xAxisIndex: 0, yAxisIndex: 0, data: cachedMA.ma5, symbol: "none", lineStyle: { width: 1, color: "#e8edf2" } },
    { name: "MA10", type: "line", xAxisIndex: 0, yAxisIndex: 0, data: cachedMA.ma10, symbol: "none", lineStyle: { width: 1, color: COLORS.amber } },
    { name: "MA20", type: "line", xAxisIndex: 0, yAxisIndex: 0, data: cachedMA.ma20, symbol: "none", lineStyle: { width: 1, color: COLORS.cyan } },
    { name: "MA60", type: "line", xAxisIndex: 0, yAxisIndex: 0, data: cachedMA.ma60, symbol: "none", lineStyle: { width: 1, color: "#b975e8" } },
    { name: "成交量", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: vols, barWidth: "60%" },
    { name: "持仓量", type: "line", xAxisIndex: 1, yAxisIndex: 2, data: ois, symbol: "none", lineStyle: { width: 2, color: "#63d8ff" } },
  ];

  if (state.subIndicator === "kdj") {
    const { k: kv, d: dv, j: jv } = Core.calcKDJ(highs, lows, closes);
    series.push({ name: "K", type: "line", xAxisIndex: 2, yAxisIndex: 3, data: kv, symbol: "none", lineStyle: { width: 1.7, color: "#e8edf2" } });
    series.push({ name: "D", type: "line", xAxisIndex: 2, yAxisIndex: 3, data: dv, symbol: "none", lineStyle: { width: 1.7, color: COLORS.amber } });
    series.push({ name: "J", type: "line", xAxisIndex: 2, yAxisIndex: 3, data: jv, symbol: "none", lineStyle: { width: 1.7, color: "#b975e8" } });
  } else if (state.subIndicator === "rsi") {
    const rsi14 = Core.calcRSI(closes, 14);
    const rsi6 = Core.calcRSI(closes, 6);
    series.push({ name: "RSI6", type: "line", xAxisIndex: 2, yAxisIndex: 3, data: rsi6, symbol: "none", lineStyle: { width: 1.7, color: COLORS.amber } });
    series.push({ name: "RSI14", type: "line", xAxisIndex: 2, yAxisIndex: 3, data: rsi14, symbol: "none", lineStyle: { width: 1.7, color: COLORS.cyan } });
  } else {
    const { dif, dea, hist } = Core.calcMACD(closes);
    const histBars = hist.map((v) => v == null ? null : ({ value: v, itemStyle: { color: v >= 0 ? COLORS.up : COLORS.down, opacity: 0.96 } }));
    series.push({ name: "MACD", type: "bar", xAxisIndex: 2, yAxisIndex: 3, data: histBars, barWidth: "60%" });
    const lineAxes = indicatorFocus ? { xAxisIndex: 3, yAxisIndex: 4 } : { xAxisIndex: 2, yAxisIndex: 3 };
    series.push({ name: "DIF", type: "line", ...lineAxes, data: dif, symbol: "none", lineStyle: { width: 1.7, color: "#e8edf2" } });
    series.push({ name: "DEA", type: "line", ...lineAxes, data: dea, symbol: "none", lineStyle: { width: 1.7, color: COLORS.amber } });
  }

  return { series, dates };
}

function renderChart(resetZoom = false) {
  if (!state.kline.length) return;
  const { series, dates } = buildSeries();
  const n = state.kline.length;
  const lastBars = Math.min(110, n);
  const start = Math.max(0, Math.round((1 - lastBars / n) * 100));
  const opt = {
    xAxis: timeAxes.map(() => ({ data: dates })),
    series,
  };
  if (resetZoom) {
    opt.dataZoom = [{ start, end: 100 }, { start, end: 100 }];
  }
  chart.setOption(opt, { replaceMerge: ["series"] });
  updateOhlcBar(n - 1);
}

function updateChartMarkLinesOnly() {
  if (!state.kline.length) return;
  chart.setOption({ series: [{ name: "K线", markLine: { data: buildPlanMarkLines() } }] });
}

chart.on("updateAxisPointer", (evt) => {
  const info = evt.axesInfo && evt.axesInfo[0];
  if (info && typeof info.value === "number") updateOhlcBar(info.value);
});
$("chart").addEventListener("mouseleave", () => updateOhlcBar(state.kline.length - 1));
chart.on("dblclick", () => {
  const n = state.kline.length;
  const lastBars = Math.min(110, n);
  const start = Math.max(0, Math.round((1 - lastBars / n) * 100));
  chart.dispatchAction({ type: "dataZoom", start, end: 100 });
});

/* ---------------- 报价头与五档深度 ---------------- */
function renderQuoteBar() {
  const q = state.quote;
  if (!q) {
    $("qb-last").textContent = "--";
    $("qb-change").textContent = "--";
    ["m-open", "m-high", "m-low", "m-preclose", "m-volume", "m-oi", "m-oidelta"].forEach((id) => {
      $(id).textContent = "--";
      $(id).style.color = "";
    });
    return;
  }
  const digits = getDigits(state.symbol);
  const ref = Core.refPrice(q);
  const color = Core.colorHex(q.last, ref);
  const change = ref != null ? (q.last - ref) : 0;
  const pct = ref ? (change / ref * 100) : 0;

  $("qb-last").textContent = Core.fmtPrice(q.last, digits);
  $("qb-last").style.color = color;
  $("qb-change").textContent = ref != null
    ? `${Core.fmtSigned(change, digits)}  ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`
    : "--";
  $("qb-change").style.color = color;

  const prev = state.prevPrice[state.symbol];
  if (prev != null && q.last !== prev) {
    const box = document.querySelector(".qb-price");
    const fCls = q.last > prev ? "flash-up" : "flash-down";
    box.classList.remove("flash-up", "flash-down");
    void box.offsetWidth;
    box.classList.add(fCls);
    setTimeout(() => box.classList.remove(fCls), 260);
  }

  const setP = (id, v) => {
    $(id).textContent = Core.fmtPrice(v, digits);
    $(id).style.color = v != null && ref != null ? Core.colorHex(v, ref) : "";
  };
  setP("m-open", q.open);
  setP("m-high", q.high);
  setP("m-low", q.low);
  $("m-preclose").textContent = Core.fmtPrice(ref, digits);
  $("m-preclose").style.color = COLORS.muted;
  $("m-volume").textContent = Core.fmtVol(q.volume);
  $("m-oi").textContent = Core.fmtVol(q.open_interest);
  const oiDelta = q.open_interest != null && q.pre_open_interest != null
    ? (q.open_interest - q.pre_open_interest)
    : null;
  $("m-oidelta").textContent = oiDelta != null ? `${oiDelta >= 0 ? "+" : ""}${Core.fmtVol(oiDelta)}` : "--";
  $("m-oidelta").style.color = oiDelta != null ? (oiDelta >= 0 ? COLORS.up : COLORS.down) : "";
  updateChartMarkLinesOnly();
}

function renderDepth() {
  const q = state.quote;
  const body = $("depth-body");
  if (!q || (!q.ask?.length && !q.bid?.length)) {
    body.innerHTML = '<div class="dc-note">等待盘口数据…</div>';
    $("dp-buy-bar").style.width = $("dp-sell-bar").style.width = "50%";
    $("depth-ratio-text").style.color = "";
    $("depth-ratio-text").textContent = "委比 --";
    return;
  }
  const digits = getDigits(state.symbol);
  const ref = Core.refPrice(q);
  const asks = q.ask || [];
  const bids = q.bid || [];
  const allVols = [...asks, ...bids].map((x) => Number(x.volume) || 0);
  const maxVol = Math.max(1, ...allVols);
  const askSum = asks.reduce((s, x) => s + (Number(x.volume) || 0), 0);
  const bidSum = bids.reduce((s, x) => s + (Number(x.volume) || 0), 0);
  const totalSum = askSum + bidSum;
  if (totalSum > 0) {
    const ratio = ((bidSum - askSum) / totalSum) * 100;
    const buyPct = (bidSum / totalSum) * 100;
    $("dp-buy-bar").style.width = `${buyPct.toFixed(1)}%`;
    $("dp-sell-bar").style.width = `${(100 - buyPct).toFixed(1)}%`;
    $("depth-ratio-text").textContent = `委比 ${ratio >= 0 ? "+" : ""}${ratio.toFixed(1)}%`;
    $("depth-ratio-text").style.color = ratio >= 0 ? COLORS.up : COLORS.down;
  } else {
    $("dp-buy-bar").style.width = $("dp-sell-bar").style.width = "50%";
    $("depth-ratio-text").style.color = "";
    $("depth-ratio-text").textContent = "委比 --";
  }

  // 买卖两列均从最优价开始。按各自档位渲染，单边缺档时另一侧仍保持原序。
  // 条形共用上面的最大挂单量，价格颜色继续以昨结等参考价为准。
  body.innerHTML = [bids, asks].map((levels, side) => {
    const buy = side === 0;
    const rows = levels.map((level, idx) => {
      const color = level.price != null && ref != null
        ? Core.colorHex(level.price, ref) : (buy ? COLORS.down : COLORS.up);
      const width = Math.min(100, ((Number(level.volume) || 0) / maxVol) * 100);
      return `<div class="depth-row ${buy ? "buy" : "sell"}">
        <div class="d-bar" style="width:${width.toFixed(1)}%"></div>
        <span class="d-label">${buy ? "买" : "卖"}${idx + 1}</span>
        <span class="d-price" style="color:${color}">${Core.fmtPrice(level.price, digits)}</span>
        <span class="d-vol">${Core.fmtVol(level.volume)}</span>
      </div>`;
    });
    return `<div class="depth-side">${rows.join("")}</div>`;
  }).join("");
}

let quoteRenderScheduled = false;
function scheduleQuoteRender() {
  if (quoteRenderScheduled) return;
  quoteRenderScheduled = true;
  requestAnimationFrame(() => {
    quoteRenderScheduled = false;
    renderQuoteBar();
    renderDepth();
  });
}

/* ---------------- 决策面板（结论置顶） ---------------- */
function renderDecision() {
  const body = $("decision-body");
  const d = state.decision;
  if (!d || d.pending) {
    body.innerHTML = `<div class="dc-note">${Core.escapeHTML(d && d.message ? d.message : "等待行情与多周期数据…")}</div>`;
    updateChartMarkLinesOnly();
    return;
  }
  const digits = getDigits(state.symbol);
  const dirColor = d.blocked_reason ? COLORS.muted : d.direction === "做多" ? COLORS.up : d.direction === "做空" ? COLORS.down : COLORS.amber;
  const total = Math.max(1, (d.score_long || 0) + (d.score_short || 0));
  const longPct = ((d.score_long || 0) / total * 100).toFixed(1);
  const shortPct = ((d.score_short || 0) / total * 100).toFixed(1);
  const rows = [
    ["入场参考", Core.fmtPrice(d.entry, digits), "#4db6e6"],
    ["止损参考", Core.fmtPrice(d.stop, digits), "#ff7675"],
    ["目标一", Core.fmtPrice(d.target1, digits), "#26a69a"],
    ["目标二", Core.fmtPrice(d.target2, digits), "#52d1a0"],
    ["建议手数", d.contracts != null ? `${d.contracts} 手` : (d.blocked_reason ? "暂停计算" : "--"), d.contracts === 0 ? COLORS.amber : null],
    ["预计止损额", d.risk_amount != null ? `¥${Core.fmtPrice(d.risk_amount, 2)} (${d.risk_percent}%)` : "--", null],
    ["目标点数", d.target_points != null ? `${d.target_points} 点` : "--", null],
    ["合约乘数", d.multiplier != null ? `${d.multiplier} 元/点` : "--", null],
  ];
  const reasons = d.rationale || [];
  const reasonsScroll = body.querySelector(".dc-rationale")?.scrollTop || 0;
  body.innerHTML = `
    <div class="dp-alert" role="status">${Core.escapeHTML(DecisionControls.status(d))}</div>
    <div class="dc-hero${d.blocked_reason ? " dp-history" : ""}">
      <div class="dc-head">
        <span id="dc-direction" style="color:${dirColor}">${d.blocked_reason ? "历史 · " : ""}${Core.escapeHTML(d.direction)}</span>
        <span id="dc-score" class="num">多 ${d.score_long} · 空 ${d.score_short} · 分差 ${Math.abs(d.score_long - d.score_short)}</span>
      </div>
      <div class="dc-scorebar">
        <div class="sb-long" style="width:${longPct}%"></div>
        <div class="sb-short" style="width:${shortPct}%"></div>
      </div>
    </div>
    <div class="dc-grid">
      ${rows.map(([label, value, color]) =>
        `<div class="dc-item"><label>${label}</label><span class="num"${color ? ` style="color:${color}"` : ""}>${Core.escapeHTML(value)}</span></div>`).join("")}
    </div>
    ${DecisionControls.factorTable(d)}
    <div class="dc-rationale-wrap">
      <div class="dc-rat-title">评估依据 · ${reasons.length} 条</div>
      <ul class="dc-rationale">
        ${reasons.map((r) => `<li>${Core.escapeHTML(r)}</li>`).join("") || `<li>暂无触发依据</li>`}
      </ul>
    </div>`;
  body.querySelector(".dc-rationale").scrollTop = reasonsScroll;
  updateChartMarkLinesOnly();
}

/* ---------------- 账户认证 ---------------- */
async function checkAuth() {
  try {
    const auth = await Core.fetchJSON("/api/v1/auth");
    const btn = $("account-btn");
    btn.textContent = auth.configured ? `账户 ${auth.account}` : "账户未登录";
    btn.style.color = auth.configured ? COLORS.muted : COLORS.amber;
    $("auth-logout").classList.toggle("hidden", !auth.configured);
    if (!auth.configured) showAuthModal("请输入天勤账户以开始接收行情");
    return auth.configured;
  } catch {}
}

function showAuthModal(message) {
  $("auth-error").textContent = message || "";
  $("auth-modal").classList.remove("hidden");
  setTimeout(() => $("auth-account").focus(), 40);
}

function hideAuthModal() {
  $("auth-modal").classList.add("hidden");
  $("auth-error").textContent = "";
}

async function saveAuth() {
  const account = $("auth-account").value.trim();
  const password = $("auth-password").value;
  if (!account || !password) { $("auth-error").textContent = "账号与密码不能为空"; return; }
  try {
    await Core.fetchJSON("/api/v1/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account, password }),
    });
    hideAuthModal();
    $("auth-password").value = "";
    await checkAuth();
    loadStatus(); loadInstruments(); loadKline(true); loadDecision();
  } catch (e) {
    $("auth-error").textContent = e.message;
  }
}

async function logoutAuth() {
  try { await Core.fetchJSON("/api/v1/auth", { method: "DELETE" }); } catch {}
  hideAuthModal();
  await checkAuth();
  loadStatus();
}

/* ---------------- 数据拉取 ---------------- */
async function loadKline(resetZoom = false) {
  if (!state.symbol) return;
  const reqId = ++state.klineReq;
  const sym = state.symbol;
  try {
    const data = await Core.fetchJSON(`/api/v1/kline/${encodeURIComponent(sym)}?period=${state.period}&count=400`, null, 45000);
    if (reqId !== state.klineReq || sym !== state.symbol) return;
    state.kline = data.bars || [];
    renderChart(resetZoom);
    $("chart-hint").textContent = "滚轮缩放 · 拖拽平移 · 双击复位 · 快捷键 1-6 切周期 · / 搜索 · P 开关计划线";
  } catch (e) {
    if (reqId !== state.klineReq || sym !== state.symbol) return;
    $("chart-hint").textContent = `K线加载失败：${e.message}`;
  }
}

async function loadDecision() {
  if (!state.symbol) {
    state.decision = null;
    renderDecision();
    DecisionControls.renderMeta(null);
    return;
  }
  const reqId = ++state.decisionReq;
  const symbol = state.symbol;
  try {
    const d = await DecisionControls.request(symbol);
    if (reqId !== state.decisionReq || symbol !== state.symbol) return;
    state.decision = d;
    DecisionControls.renderMeta(d);
    renderDecision();
  } catch (e) {
    if (reqId !== state.decisionReq || symbol !== state.symbol) return;
    state.decision = null;
    renderDecision();
    DecisionControls.renderMeta(null, `评估不可用：${e.message}`);
  }
}
window.addEventListener("decisionprofilechange", () => {
  state.decision = null;
  renderDecision();
  loadDecision();
});

async function loadStatus() {
  try {
    const st = await Core.fetchJSON("/api/v1/status");
    if (st.version) $("brand-ver").textContent = `V${st.version}`;
    const pill = $("conn-status");
    const ok = !!st.connected;
    pill.className = `conn-pill ${ok ? "ok" : (st.error ? "err" : "")}`;
    $("conn-text").textContent = ok ? "行情已连接" : (st.error ? `未连接：${st.error.slice(0, 24)}` : "连接中…");

    const banner = $("catalog-banner");
    if (st.catalog_loading) {
      banner.classList.remove("hidden");
      banner.textContent = `合约目录后台同步中${st.catalog_progress ? `（${st.catalog_progress}）` : ""}，主流品种与实时行情已可用…`;
    } else {
      banner.classList.add("hidden");
    }

    const prevComplete = state.catalogComplete;
    state.catalogComplete = !!st.catalog_complete;
    const futuresCount = Number(st.futures_count || 0);
    const catalogUpgraded = (state.catalogComplete && !prevComplete)
      || (state.catalogComplete && futuresCount > 0 && futuresCount !== state.lastFuturesCount);
    if (futuresCount > 0) state.lastFuturesCount = futuresCount;

    // 天勤实时合约目录同步完成后自动刷新搜索列表
    if (catalogUpgraded) {
      loadInstruments(false);
    }
  } catch {}
}

/* ---------------- WebSocket ---------------- */
function initWS() {
  const updateLive = Core.liveChartUpdater(state, () => loadKline(false), () => renderChart(false));
  state.wsClient = new Core.MarketWS({
    onStateChange: (s) => {
      const el = $("st-ws");
      if (s === "open") { el.textContent = "WebSocket：已连接"; el.className = "ok"; }
      else if (s === "connecting") { el.textContent = "WebSocket：连接中…"; el.className = ""; }
      else { el.textContent = "WebSocket：重连中…"; el.className = "err"; }
    },
    onQuote: (symbol, data, type, latMs) => {
      const prev = state.quotes[symbol] ? state.quotes[symbol].last : null;
      state.prevPrice[symbol] = prev;
      state.quotes[symbol] = data;
      updateWatchRow(symbol, data);

      if (symbol === state.symbol) {
        state.quote = data;
        scheduleQuoteRender();
        updateLive(data);
        const latText = latMs != null ? ` · 延迟 ${latMs.toFixed(0)}ms` : "";
        $("st-updated").textContent = `更新：${new Date().toLocaleTimeString("zh-CN", { hour12: false })}${latText}`;
      }
    },
  });
  syncSubscriptions();
  state.wsClient.connect();
}

/* ---------------- 合约切换 ---------------- */
async function switchSymbol(symbol, metaItem = null) {
  if (!symbol) return;
  if (metaItem) state.watchlistMeta[symbol] = metaItem;
  if (symbol === state.symbol && state.kline.length) return;
  state.symbol = symbol;
  $("decision").scrollTop = 0;
  if (state.watchlist.includes(symbol)) {
    try { localStorage.setItem("desktopSymbol", symbol); } catch {}
  }
  state.quote = state.quotes[symbol] || null;
  state.decision = null;
  state.kline = [];
  chart.setOption({ xAxis: timeAxes.map(() => ({ data: [] })), series: [] }, { replaceMerge: ["series"] });
  updateOhlcBar(-1);
  updateSymbolMeta();
  $("st-updated").textContent = "更新：--";
  $("st-symbol").textContent = `合约：${symbol}`;
  updateFavButton();
  DecisionControls.renderMeta(null);
  renderContractList();
  renderWatchlist();
  renderQuoteBar();
  renderDepth();
  renderDecision();
  syncSubscriptions();
  loadKline(true);
  loadDecision();
}

/* ---------------- 目录宽度与底部面板高度调节 ---------------- */
function bindResizer(handleId, targetId, isLeft) {
  const handle = $(handleId);
  const panel = $(targetId);
  if (!handle || !panel) return;
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    // 目录向右扩展，底部面板向上扩展。具体尺寸上限由布局样式限定。
    const origin = isLeft ? e.clientX : e.clientY;
    const size = isLeft ? panel.offsetWidth : panel.offsetHeight;
    handle.classList.add("dragging");
    const onMove = (ev) => {
      const delta = isLeft ? ev.clientX - origin : origin - ev.clientY;
      panel.style[isLeft ? "width" : "height"] = Math.max(0, size + delta) + "px";
    };
    const onUp = () => {
      handle.classList.remove("dragging");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      chart.resize();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

/* ---------------- 交互与快捷键 ---------------- */
let desktopComposing = false;
// 鼠标滚轮浏览横向自选，触控板的原生水平滚动保持不变。
$("watchlist").addEventListener("wheel", (event) => {
  if (!event.deltaX && !event.ctrlKey) $("watchlist").scrollLeft += event.deltaY;
});
// 全局搜索仍在顶栏可用，聚焦时通过原折叠按钮同步恢复结果栏和拖动柄。
$("search").addEventListener("focus", () => {
  if ($("sidebar").classList.contains("collapsed")) $("toggle-left").click();
});
$("search").addEventListener("compositionstart", () => { desktopComposing = true; });
$("search").addEventListener("compositionend", () => {
  desktopComposing = false;
  const kw = $("search").value.trim();
  $("search-clear").classList.toggle("hidden", !kw);
  if (kw) resetDesktopFilterChips();
  clearTimeout(searchTimer);
  loadInstruments(false);
});
$("search").addEventListener("input", () => {
  const kw = $("search").value.trim();
  $("search-clear").classList.toggle("hidden", !kw);
  if (desktopComposing) return;
  if (kw) resetDesktopFilterChips();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadInstruments(false), 180);
});
$("search-clear").addEventListener("click", () => {
  $("search").value = "";
  $("search-clear").classList.add("hidden");
  loadInstruments(false);
  $("search").focus();
});
$("inst-refresh").addEventListener("click", () => loadInstruments(true));
$("search").addEventListener("keydown", (e) => {
  const items = filteredInstruments();
  if (!items.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    state.kbIndex = Math.min(items.length - 1, state.kbIndex + 1);
    renderContractList();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    state.kbIndex = Math.max(0, state.kbIndex - 1);
    renderContractList();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const target = items[state.kbIndex >= 0 ? state.kbIndex : 0];
    if (target) switchSymbol(target.symbol);
  }
});

$("periods").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  setPeriod(Number(btn.dataset.period));
});

function setPeriod(p) {
  if (!Core.PERIODS.some((x) => x.p === p)) return;
  state.kline = [];
  updateOhlcBar(-1);
  chart.setOption({ xAxis: timeAxes.map(() => ({ data: [] })), series: [] }, { replaceMerge: ["series"] });
  state.period = p;
  try { localStorage.setItem("desktopPeriod", String(p)); } catch {}
  document.querySelectorAll("#periods button").forEach((b) =>
    b.classList.toggle("active", Number(b.dataset.period) === p));
  loadKline(true);
}

$("sub-indicators").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  state.subIndicator = btn.dataset.ind;
  try { localStorage.setItem("desktopSubInd", state.subIndicator); } catch {}
  document.querySelectorAll("#sub-indicators button").forEach((b) =>
    b.classList.toggle("active", b.dataset.ind === state.subIndicator));
  updateIndicatorLayout();
});

function updateIndicatorLayout() {
  const split = indicatorFocus && state.subIndicator === "macd";
  chart.resize();
  chart.setOption({ ...chartLayout(), yAxis: [{}, {}, {}, {}, { show: split }] });
  renderChart(false);
}

$("expand-indicators").addEventListener("click", (event) => {
  indicatorFocus = !indicatorFocus;
  $("app").classList.toggle("indicator-focus", indicatorFocus);
  event.currentTarget.setAttribute("aria-pressed", String(indicatorFocus));
  event.currentTarget.classList.toggle("active", indicatorFocus);
  event.currentTarget.textContent = indicatorFocus ? "还原布局" : "放大副图";
  updateIndicatorLayout();
});

$("toggle-plan-lines").addEventListener("click", () => {
  state.showPlanLines = !state.showPlanLines;
  try { localStorage.setItem("showPlanLines", state.showPlanLines ? "1" : "0"); } catch {}
  $("toggle-plan-lines").classList.toggle("active", state.showPlanLines);
  updateChartMarkLinesOnly();
});

$("toggle-left").addEventListener("click", () => {
  const collapsed = $("sidebar").classList.toggle("collapsed");
  $("resizer-left").classList.toggle("hidden", collapsed);
  $("toggle-left").setAttribute("aria-expanded", String(!collapsed));
});
$("toggle-right").addEventListener("click", () => {
  const collapsed = $("right-panel").classList.toggle("collapsed");
  $("resizer-right").classList.toggle("hidden", collapsed);
  $("toggle-right").setAttribute("aria-expanded", String(!collapsed));
});

$("exchange-tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  document.querySelectorAll("#exchange-tabs button").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  state.exchange = btn.dataset.ex || "";
  loadInstruments();
});

$("sector-tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  document.querySelectorAll("#sector-tabs button").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  state.sector = btn.dataset.sector || "";
  renderContractList();
});

$("qb-fav").addEventListener("click", toggleWatch);
$("dc-refresh").addEventListener("click", loadDecision);
$("conn-status").addEventListener("click", async () => {
  $("conn-text").textContent = "正在重连…";
  try { await Core.fetchJSON("/api/v1/reconnect", { method: "POST" }); } catch {}
  if (state.wsClient) state.wsClient.forceReconnect();
  setTimeout(loadStatus, 1500);
});

$("account-btn").addEventListener("click", () => showAuthModal());
$("auth-save").addEventListener("click", saveAuth);
$("auth-cancel").addEventListener("click", hideAuthModal);
$("auth-logout").addEventListener("click", logoutAuth);
$("auth-password").addEventListener("keydown", (e) => { if (e.key === "Enter") saveAuth(); });

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("auth-modal").classList.contains("hidden")) hideAuthModal();
    else if (document.activeElement === $("search")) $("search").blur();
    return;
  }
  const tag = (document.activeElement && document.activeElement.tagName || "").toLowerCase();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("search").focus();
    $("search").select();
    return;
  }
  if (tag === "input" || tag === "textarea") return;
  if (e.key === "/") {
    e.preventDefault();
    $("search").focus();
  } else if (e.key >= "1" && e.key <= "6") {
    setPeriod(Core.PERIODS[Number(e.key) - 1].p);
  } else if (e.key.toLowerCase() === "f") {
    toggleWatch();
  } else if (e.key.toLowerCase() === "p") {
    $("toggle-plan-lines").click();
  }
});

function updateClockAndSession() {
  const now = new Date();
  $("st-clock").textContent = now.toLocaleTimeString("zh-CN", { hour12: false });
  const info = Core.getTradingSessionInfo(now);
  $("st-session").textContent = `期货 · ${info.label}`;
}

/* ---------------- 启动与按需节流轮询 ---------------- */
async function init() {
  document.querySelectorAll("#periods button").forEach((b) =>
    b.classList.toggle("active", Number(b.dataset.period) === state.period));
  document.querySelectorAll("#sub-indicators button").forEach((b) =>
    b.classList.toggle("active", b.dataset.ind === state.subIndicator));
  $("toggle-plan-lines").classList.toggle("active", state.showPlanLines);

  bindResizer("resizer-left", "sidebar", true);
  bindResizer("resizer-right", "right-panel", false);
  chart.setOption(baseOption);
  updateClockAndSession();
  setInterval(updateClockAndSession, 1000);

  checkAuth();
  await loadWatchlistFromServer();
  loadStatus();
  loadInstruments(false);
  if (state.symbol) {
    loadKline(true);
    loadDecision();
  }
  initWS();

  // 智能节流：窗口不可见时不刷；盘中高频，休市自动降频
  let tickCount = 0;
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    tickCount += 1;
    const active = Core.getTradingSessionInfo().active;
    if (active ? (tickCount % 2 === 0) : (tickCount % 6 === 0)) loadDecision(); // 盘中 10s，休市 30s
    if (active ? (tickCount % 6 === 0) : (tickCount % 18 === 0)) loadKline(false); // 盘中 30s（末根已由 WS 实时推），休市 90s
    if (tickCount % 3 === 0) loadStatus(); // 15s
  }, 5000);

  // 信息栏换行或面板拖动也会改变图表高度，窗口尺寸可能完全不变。
  new ResizeObserver(() => {
    chart.resize();
    chart.setOption(chartLayout());
  }).observe($("chart"));
}
init();
