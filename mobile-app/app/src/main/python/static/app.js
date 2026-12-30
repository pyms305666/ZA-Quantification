/* ZA量化 Android 移动版主逻辑 · 基于共享内核 ZAQuantCore */
"use strict";

const Core = window.ZAQuantCore;
const UP = Core.COLORS.up, DOWN = Core.COLORS.down, AMBER = Core.COLORS.amber, CYAN = Core.COLORS.cyan;
const $ = (id) => document.getElementById(id);

let savedRecents = [];
try {
  const r = JSON.parse(localStorage.getItem("recentSearches") || "[]");
  if (Array.isArray(r)) savedRecents = r.slice(0, 6);
} catch {}

const savedPeriod = Number(localStorage.getItem("klinePeriod"));
const state = {
  symbol: "",
  period: Core.PERIODS.some((x) => x.p === savedPeriod) ? savedPeriod : 300,
  subIndicator: localStorage.getItem("mobileSubInd") || "vol", // vol | macd | kdj | rsi
  showPlanLines: localStorage.getItem("mobilePlanLines") !== "0",
  kline: [],
  klineReq: 0,
  quote: null,
  quotes: {},
  prevPrice: {},
  decision: null,
  decisionReq: 0,
  instruments: [],
  allInstruments: [],
  watchlistMeta: {},
  exchange: "",
  sector: "",
  watchlist: [],
  recentSearches: savedRecents,
  editWatchlist: false,
  screen: "quotes",
  wsClient: null,
  chart: null,
  subChart: null,
  catalogReady: false,
  catalogComplete: false,
  lastFuturesCount: 0,
  instrumentsLoading: false,
  searchPage: 0,
  searchPageSize: 50,
};

function getInstrument(symbol) {
  if (!symbol) return null;
  return state.allInstruments.find((x) => x.symbol === symbol)
    || state.instruments.find((x) => x.symbol === symbol)
    || state.watchlistMeta[symbol]
    || null;
}

function getDigits(symbol) {
  const inst = getInstrument(symbol);
  if (inst && inst.price_tick != null) return Core.getDigits(symbol, [inst]);
  return Core.getDigits(symbol, state.allInstruments.length ? state.allInstruments : state.instruments);
}

function displayName(symbol) {
  if (!symbol) return "未选择合约";
  const inst = getInstrument(symbol);
  return inst ? (inst.name || inst.instrument_id) : (symbol.split(".")[1] || symbol);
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
    const saved = localStorage.getItem("mobileSymbol") || "";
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
  updateSymbolHeaders();
  renderIndexCards();
  renderWatchlist();
  if (state.quote) renderQuote();
}

function updateSymbolHeaders() {
  if (!state.symbol) {
    $("k-name").textContent = "请搜索并选择合约";
    $("k-code").textContent = "--";
    $("d-code").textContent = "--";
    $("d-name").textContent = "五档盘口";
    $("dd-sym").textContent = "请先在行情页搜索选择合约";
    $("k-star").textContent = "☆";
    $("k-star").className = "icon-btn star-ic muted";
    return;
  }
  const name = displayName(state.symbol);
  $("k-name").textContent = name;
  $("k-code").textContent = state.symbol;
  $("d-code").textContent = state.symbol;
  $("d-name").textContent = `${name} · 五档盘口`;
  $("dd-sym").textContent = `${name} (${state.symbol})`;
  const watched = state.watchlist.includes(state.symbol);
  $("k-star").textContent = watched ? "★" : "☆";
  $("k-star").className = `icon-btn star-ic ${watched ? "amber" : "muted"}`;
}

/* ---------- 屏幕切换 ---------- */
function showScreen(name) {
  for (const s of document.querySelectorAll(".screen")) s.classList.add("hidden");
  $("screen-" + name).classList.remove("hidden");
  for (const t of document.querySelectorAll("#tabbar .tab")) {
    t.classList.toggle("active", t.dataset.s === name || (name === "depth" && t.dataset.s === "kline"));
  }
  document.body.classList.toggle("on-kline", name === "kline");
  state.screen = name;
  if (name === "kline") {
    updateSymbolHeaders();
    setTimeout(() => { state.chart && state.chart.resize(); state.subChart && state.subChart.resize(); }, 60);
    if (!state.kline.length) loadKline();
  }
  if (name === "quotes") { renderIndexCards(); renderWatchlist(); }
  if (name === "depth") renderDepth();
  if (name === "decision" && (!state.decision || state.decision.pending)) loadDecision();
}

/* ---------- 顶部横向自选行情 ---------- */
function renderIndexCards() {
  const box = $("idx-strip");
  const symbols = state.watchlist;
  if (!symbols.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  box.classList.remove("hidden");
  box.innerHTML = symbols.map((sym) => {
    const q = state.quotes[sym];
    const digits = getDigits(sym);
    const ref = Core.refPrice(q);
    const cls = q ? Core.colorClass(q.last, ref) : "muted";
    const pct = q && ref ? ((q.last - ref) / ref * 100) : null;
    const chg = q && ref ? (q.last - ref) : null;
    return `<div class="idx-card${sym === state.symbol ? " selected" : ""}" data-idx-sym="${Core.escapeHTML(sym)}">
      <div class="n">${Core.escapeHTML(displayName(sym))}</div>
      <div class="v num ${cls}" data-role="v">${q ? Core.fmtPrice(q.last, digits) : "--"}</div>
      <div class="c num ${cls}" data-role="c">${chg != null ? `${Core.fmtSigned(chg, digits)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)` : "--"}</div>
    </div>`;
  }).join("");
  box.querySelectorAll(".idx-card").forEach((card) => {
    card.addEventListener("click", () => switchSymbol(card.dataset.idxSym));
  });
}

function updateIndexCard(symbol, q) {
  const card = $("idx-strip").querySelector(`.idx-card[data-idx-sym="${CSS.escape(symbol)}"]`);
  if (!card || !q) return;
  const digits = getDigits(symbol);
  const ref = Core.refPrice(q);
  const cls = Core.colorClass(q.last, ref);
  const chg = ref ? (q.last - ref) : null;
  const pct = ref ? (chg / ref * 100) : null;
  const vEl = card.querySelector('[data-role="v"]');
  const cEl = card.querySelector('[data-role="c"]');
  if (vEl) { vEl.textContent = Core.fmtPrice(q.last, digits); vEl.className = `v num ${cls}`; }
  if (cEl) {
    cEl.textContent = chg != null ? `${Core.fmtSigned(chg, digits)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)` : "--";
    cEl.className = `c num ${cls}`;
  }
  flashEl(card, symbol, q.last);
}

function flashEl(el, symbol, last) {
  const prev = state.prevPrice[symbol];
  if (prev == null || last === prev) return;
  const cls = last > prev ? "flash-up" : "flash-down";
  el.classList.remove("flash-up", "flash-down");
  void el.offsetWidth;
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), 250);
}

/* ---------- 自选列表（后端持久化维持，取消即停订清缓存） ---------- */
async function addWatch(symbol, metaItem = null) {
  if (!symbol) return false;
  if (metaItem) state.watchlistMeta[symbol] = metaItem;
  try {
    const res = await Core.addWatchlist(symbol);
    const addedSym = res.symbol || symbol;
    if (res.instrument) state.watchlistMeta[addedSym] = res.instrument;
    state.watchlist = Array.isArray(res.symbols) ? res.symbols : [...state.watchlist, addedSym];
    if (!state.symbol) {
      state.symbol = addedSym;
      try { localStorage.setItem("mobileSymbol", addedSym); } catch {}
    }
    updateSymbolHeaders();
    renderIndexCards();
    renderWatchlist();
    syncSubscriptions();
    showToast(`已加入自选并持久维持：${displayName(addedSym)}`, 1800);
    return true;
  } catch (e) {
    showToast(`加入自选失败：${e.message}`, 2600);
    return false;
  }
}

async function removeWatch(symbol) {
  if (!symbol) return false;
  const label = displayName(symbol);
  try {
    const res = await Core.removeWatchlist(symbol);
    state.watchlist = Array.isArray(res.symbols)
      ? res.symbols
      : state.watchlist.filter((s) => s !== symbol);
  } catch (e) {
    showToast(`取消自选失败：${e.message}`, 2600);
    return false;
  }
  delete state.quotes[symbol];
  delete state.prevPrice[symbol];
  delete state.watchlistMeta[symbol];
  if (symbol === state.symbol) {
    state.symbol = state.watchlist[0] || "";
    resetSymbolView();
    if (state.symbol) {
      loadDecision();
      try { localStorage.setItem("mobileSymbol", state.symbol); } catch {}
    } else {
      try { localStorage.removeItem("mobileSymbol"); } catch {}
    }
  }
  updateSymbolHeaders();
  syncSubscriptions();
  renderIndexCards();
  renderWatchlist();
  renderSearch();
  showToast(`已取消自选并停止维持：${label}`, 1800);
  return true;
}

function renderWatchlist() {
  const box = $("watchlist");
  $("q-count").textContent = String(state.watchlist.length);
  $("wl-edit-btn").textContent = state.editWatchlist ? "完成" : "管理";
  if (!state.watchlist.length) {
    box.innerHTML = '<div class="wl-empty">暂无自选合约<br>在下方搜索天勤合约（中文 / 拼音缩写 / 代码）后点 ☆ 加入自选，加入后本地持久化实时维持</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const code of state.watchlist) {
    const q = state.quotes[code];
    const digits = getDigits(code);
    const ref = Core.refPrice(q);
    const cls = q ? Core.colorClass(q.last, ref) : "muted";
    const pct = q && ref ? ((q.last - ref) / ref * 100) : null;
    const chg = q && ref ? (q.last - ref) : null;

    const row = document.createElement("div");
    row.className = "watch-row";
    row.dataset.wlSym = code;
    row.innerHTML = `<div class="l"><div class="nm">${Core.escapeHTML(displayName(code))}</div>`
      + `<div class="cd num">${Core.escapeHTML(code)}</div></div>`
      + `<div class="p num"><div class="last ${cls}" data-role="last">${q ? Core.fmtPrice(q.last, digits) : "--"}</div>`
      + `<div class="chg ${cls}" data-role="chg">${chg != null ? `${Core.fmtSigned(chg, digits)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)` : "--"}</div></div>`
      + `<button type="button" class="del ${state.editWatchlist ? "" : "hidden"}" data-sym="${Core.escapeHTML(code)}" aria-label="删除">✕</button>`;

    // 轻触左滑显示删除按钮
    let sx = 0;
    row.addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; }, { passive: true });
    row.addEventListener("touchend", (e) => {
      const dx = e.changedTouches[0].clientX - sx;
      const delBtn = row.querySelector(".del");
      if (dx < -45) delBtn.classList.remove("hidden");
      else if (dx > 35 && !state.editWatchlist) delBtn.classList.add("hidden");
    }, { passive: true });

    row.addEventListener("click", (e) => {
      if (e.target.closest(".del")) {
        e.stopPropagation();
        removeWatch(code);
        return;
      }
      switchSymbol(code);
    });
    frag.appendChild(row);
  }
  box.textContent = "";
  box.appendChild(frag);
}

function updateWatchPrice(symbol, q) {
  if (!q) return;
  const row = $("watchlist").querySelector(`.watch-row[data-wl-sym="${CSS.escape(symbol)}"]`);
  if (!row) return;
  const digits = getDigits(symbol);
  const ref = Core.refPrice(q);
  const cls = Core.colorClass(q.last, ref);
  const chg = ref ? (q.last - ref) : null;
  const pct = ref ? (chg / ref * 100) : null;
  const lEl = row.querySelector('[data-role="last"]');
  const cEl = row.querySelector('[data-role="chg"]');
  if (lEl) { lEl.textContent = Core.fmtPrice(q.last, digits); lEl.className = `last ${cls}`; }
  if (cEl) {
    cEl.textContent = chg != null ? `${Core.fmtSigned(chg, digits)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)` : "--";
    cEl.className = `chg ${cls}`;
  }
  flashEl(row, symbol, q.last);
}

/* ---------- 搜索、板块筛选与分页列表 ---------- */
function filteredInstruments() {
  const kw = $("search") ? $("search").value.trim() : "";
  if (kw || !state.sector) return state.instruments;
  return state.instruments.filter((it) => Core.sectorOf(it.symbol) === state.sector);
}

function resetFilterChips() {
  if (state.exchange) {
    state.exchange = "";
    document.querySelectorAll("#ex-tabs button").forEach((x) =>
      x.classList.toggle("active", !x.dataset.ex));
  }
  if (state.sector) {
    state.sector = "";
    document.querySelectorAll("#sec-tabs button").forEach((x) =>
      x.classList.toggle("active", !x.dataset.sector));
  }
}

function renderRecentSearches() {
  const box = $("recent-searches");
  if (!state.recentSearches.length) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = state.recentSearches.map((kw) =>
    `<button type="button" data-kw="${Core.escapeHTML(kw)}">${Core.escapeHTML(kw)}</button>`).join("");
  box.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("search").value = btn.dataset.kw;
      $("search-clear").classList.remove("hidden");
      loadInstruments(btn.dataset.kw);
    });
  });
}

function recordSearch(kw) {
  const v = (kw || "").trim();
  if (!v) return;
  state.recentSearches = [v, ...state.recentSearches.filter((x) => x !== v)].slice(0, 6);
  try { localStorage.setItem("recentSearches", JSON.stringify(state.recentSearches)); } catch {}
  renderRecentSearches();
}

function renderSearch() {
  $("resultlist").innerHTML = "";
  state.searchPage = 0;
  const list = filteredInstruments();
  if (!list.length) {
    const kw = $("search").value.trim();
    $("resultlist").innerHTML = `<div class="watch-row"><div class="l"><div class="cd">${
      kw
        ? `未找到“${Core.escapeHTML(kw)}”，支持中文、拼音缩写（lw / hj / dp）或合约代码（rb2705）`
        : "天勤合约加载中…"
    }</div></div></div>`;
    return;
  }
  appendSearchPage();
}

function appendSearchPage() {
  const box = $("resultlist");
  const list = filteredInstruments();
  const start = state.searchPage * state.searchPageSize;
  if (start >= list.length) return;
  const slice = list.slice(start, start + state.searchPageSize);
  const frag = document.createDocumentFragment();
  for (const it of slice) {
    const isWatched = state.watchlist.includes(it.symbol);
    const row = document.createElement("div");
    row.className = "watch-row";
    const secLabel = it.category || Core.sectorOf(it.symbol);
    const pyBadge = it.py_wh ? ` · ${it.py_wh.split(",")[0]}` : "";
    row.innerHTML = `<div class="l"><div class="nm">${Core.escapeHTML(it.name || it.instrument_id)}</div>`
      + `<div class="cd num">${Core.escapeHTML(it.symbol)} · ${Core.escapeHTML(secLabel)}${Core.escapeHTML(pyBadge)}</div></div>`
      + `<div class="p"><span class="star-btn ${isWatched ? "amber" : "muted"}" data-sym="${Core.escapeHTML(it.symbol)}">${isWatched ? "★" : "☆"}</span></div>`;
    row.addEventListener("click", (e) => {
      if (e.target.closest(".star-btn")) return;
      const kw = $("search").value.trim();
      if (kw) recordSearch(kw);
      switchSymbol(it.symbol, it);
    });
    const starBtn = row.querySelector(".star-btn");
    starBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const wasWatched = state.watchlist.includes(it.symbol);
      if (wasWatched) {
        await removeWatch(it.symbol);
      } else {
        await addWatch(it.symbol, it);
      }
      const nowWatched = state.watchlist.includes(it.symbol);
      starBtn.textContent = nowWatched ? "★" : "☆";
      starBtn.className = `star-btn ${nowWatched ? "amber" : "muted"}`;
    });
    frag.appendChild(row);
  }
  box.appendChild(frag);
  state.searchPage += 1;
}

$("screen-quotes").addEventListener("scroll", () => {
  if (state.screen !== "quotes") return;
  const el = $("screen-quotes");
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80) appendSearchPage();
}, { passive: true });

/* ---------- K 线图表（MA5/10/20 + 计划线 + 副图切换 + 长按查价） ---------- */
let mobileMA20 = [];

function updateMobileOhlc(idx) {
  const k = state.kline;
  if (!k.length) return;
  const i = (idx == null || idx < 0 || idx >= k.length) ? k.length - 1 : idx;
  const b = k[i];
  const d = getDigits(state.symbol);
  $("ko-time").textContent = Core.fmtTime(b.datetime, state.period);
  $("ko-o").textContent = Core.fmtPrice(b.open, d);
  $("ko-h").textContent = Core.fmtPrice(b.high, d);
  $("ko-l").textContent = Core.fmtPrice(b.low, d);
  $("ko-c").textContent = Core.fmtPrice(b.close, d);
  $("ko-c").style.color = b.close >= b.open ? UP : DOWN;
  $("ko-ma").textContent = mobileMA20[i] != null ? Core.fmtPrice(mobileMA20[i], d) : "--";
}

function buildMobileMarkLines() {
  const lines = [];
  const d = getDigits(state.symbol);
  if (state.quote && typeof state.quote.last === "number") {
    lines.push({
      yAxis: state.quote.last,
      lineStyle: { color: AMBER, type: "dashed", width: 1 },
      label: {
        position: "end", backgroundColor: AMBER, color: "#0c1015",
        padding: [1, 4], borderRadius: 2, fontSize: 9, fontWeight: 700,
        formatter: Core.fmtPrice(state.quote.last, d),
      },
    });
  }
  const dc = state.decision;
  if (state.showPlanLines && dc && !dc.pending && dc.data_ok && !dc.blocked_reason && dc.contracts > 0) {
    for (const [k, label, color] of [["entry", "入场", CYAN], ["stop", "止损", "#ff6b6b"], ["target1", "目标1", DOWN], ["target2", "目标2", "#52d1a0"]]) {
      if (typeof dc[k] === "number" && Number.isFinite(dc[k])) {
        lines.push({
          yAxis: dc[k],
          lineStyle: { color, type: "dashed", width: 1 },
          label: {
            position: { entry: "insideStartTop", stop: "insideMiddleTop",
              target1: "insideEndTop", target2: "insideStartBottom" }[k],
            color, backgroundColor: "rgba(12,16,21,.8)",
            padding: [1, 4], borderRadius: 2, fontSize: 9, formatter: `${label} ${Core.fmtPrice(dc[k], d)}`,
          },
        });
      }
    }
  }
  return lines;
}

let indicatorFocus = false;

function initCharts() {
  try {
    state.chart = echarts.init($("k-chart"));
    state.subChart = echarts.init($("k-subchart"));
    state.chart.setOption({
      animation: false, backgroundColor: "transparent",
      progressive: 200, progressiveThreshold: 500,
      tooltip: { trigger: "axis", axisPointer: { type: "cross", lineStyle: { color: "#4e5d6e" } }, formatter: () => "" },
      grid: { left: 8, right: 62, top: 22, bottom: 23 },
      xAxis: { type: "category", data: [], axisLine: { lineStyle: { color: "#393854" } }, axisLabel: { color: "#b4b1cd", fontSize: 9, hideOverlap: true }, axisTick: { show: false } },
      yAxis: { scale: true, position: "right", splitLine: { lineStyle: { color: "#32304b" } }, axisLabel: { color: "#b4b1cd", fontSize: 10, hideOverlap: true } },
      dataZoom: [{ type: "inside", xAxisIndex: 0, start: 40, end: 100 }],
      series: [
        { type: "candlestick", data: [], itemStyle: { color: UP, color0: DOWN, borderColor: UP, borderColor0: DOWN }, markLine: { silent: true, symbol: "none", data: [] } },
        { type: "line", data: [], symbol: "none", lineStyle: { width: 1, color: "#e8edf2" } },
        { type: "line", data: [], symbol: "none", lineStyle: { width: 1, color: AMBER } },
        { type: "line", data: [], symbol: "none", lineStyle: { width: 1, color: CYAN } },
      ],
    });
    // 主图与两层副图使用相同的左右边距和时间窗口，双指缩放时保持逐柱对齐。
    state.subChart.setOption({
      animation: false,
      grid: [{ left: 8, right: 62 }, { left: 8, right: 62 }],
      xAxis: [0, 1].map(gridIndex => ({ type: "category", gridIndex, show: false, data: [] })),
      yAxis: [0, 1].map(gridIndex => ({
        gridIndex, position: "right", scale: true, splitNumber: 2,
        splitLine: { lineStyle: { color: "#34324d" } },
        axisLabel: { color: "#b4b1cd", fontSize: 10, hideOverlap: true },
      })),
      dataZoom: [{ type: "inside", xAxisIndex: [0, 1], start: 40, end: 100 }],
    });
    echarts.connect([state.chart, state.subChart]);
    state.chart.on("updateAxisPointer", (evt) => {
      const info = evt.axesInfo && evt.axesInfo[0];
      if (info && typeof info.value === "number") updateMobileOhlc(info.value);
    });
  } catch (e) { console.log("initCharts fail:", e); }
}

function renderKline() {
  const k = state.kline;
  if (!k.length || !state.chart || !state.subChart) return;
  const dates = k.map((b) => Core.fmtTime(b.datetime, state.period));
  const ohlc = k.map((b) => [b.open, b.close, b.low, b.high]);
  const closes = k.map((b) => b.close);
  const highs = k.map((b) => b.high);
  const lows = k.map((b) => b.low);
  const ma5 = Core.calcMA(closes, 5);
  const ma10 = Core.calcMA(closes, 10);
  mobileMA20 = Core.calcMA(closes, 20);

  state.chart.setOption({
    xAxis: { data: dates },
    series: [
      { data: ohlc, markLine: { data: buildMobileMarkLines() } },
      { data: ma5 },
      { data: ma10 },
      { data: mobileMA20 },
    ],
  }, { lazyReplace: true });

  // 量仓单位不同，分区展示。放大 MACD 时双线独立缩放，柱图始终保留零轴。
  const mode = state.subIndicator;
  const split = mode === "vol" || (indicatorFocus && mode === "macd");
  const subSeries = [];
  const line = (name, data, color, axis = 0) => ({
    name, data, type: "line", symbol: "none", xAxisIndex: axis, yAxisIndex: axis,
    lineStyle: { width: 1.8, color },
  });
  let caption;
  if (mode === "vol") {
    caption = "成交量";
    subSeries.push({
      name: caption, type: "bar", barWidth: "62%",
      data: k.map(b => ({ value: b.volume, itemStyle: { color: b.close >= b.open ? UP : DOWN } })),
    }, line("持仓量", k.map(b => b.open_interest), "#63d8ff", 1));
  } else if (mode === "kdj") {
    caption = "K / D / J";
    const values = Core.calcKDJ(highs, lows, closes);
    subSeries.push(line("K", values.k, "#f3efff"), line("D", values.d, AMBER), line("J", values.j, "#c9a2ff"));
  } else if (mode === "rsi") {
    caption = "RSI 6 / 14";
    subSeries.push(line("RSI6", Core.calcRSI(closes, 6), AMBER), line("RSI14", Core.calcRSI(closes, 14), CYAN));
  } else {
    caption = split ? "DIF / DEA" : "DIF / DEA / MACD";
    const { dif, dea, hist } = Core.calcMACD(closes);
    const axis = split ? 1 : 0;
    subSeries.push({
      name: "MACD", type: "bar", xAxisIndex: axis, yAxisIndex: axis, barWidth: "62%",
      data: hist.map(v => v == null ? null : ({ value: v, itemStyle: { color: v >= 0 ? UP : DOWN } })),
    }, line("DIF", dif, "#f3efff"), line("DEA", dea, AMBER));
  }
  const barAxis = mode === "macd" && split;
  const titleStyle = { color: "#c9b4fa", fontSize: 11, fontWeight: 500 };
  state.subChart.setOption({
    title: [
      { text: caption, left: 8, top: 3, padding: 0, textStyle: titleStyle },
      { text: barAxis ? "MACD 柱 · 零轴" : "持仓量", show: split, left: 8, top: "51%", padding: 0, textStyle: titleStyle },
    ],
    grid: [
      { top: 20, bottom: split ? "51%" : 9 },
      { top: "62%", bottom: 9 },
    ],
    xAxis: [{ data: dates }, { data: dates }],
    yAxis: [
      { scale: mode !== "vol" && (mode !== "macd" || split), min: mode === "vol" ? 0 : null },
      { show: split, scale: !barAxis },
    ],
    series: subSeries,
  }, { replaceMerge: ["series"] });
  updateMobileOhlc(k.length - 1);
}

function refreshMobileMarkLines() {
  if (!state.chart || !state.kline.length) return;
  state.chart.setOption({ series: [{ markLine: { data: buildMobileMarkLines() } }] });
}

/* ---------- 五档盘口（含挂单深度条与委比） ---------- */
function renderDepth() {
  const body = $("depth-body");
  if (!body) return;
  const q = state.quote;
  updateSymbolHeaders();
  if (!q) {
    $("d-ratio").textContent = "委比 --";
    $("m-dp-buy").style.width = $("m-dp-sell").style.width = "50%";
    body.innerHTML = '<div style="text-align:center;padding:40px;color:var(--muted);">暂无盘口数据</div>';
    return;
  }
  const digits = getDigits(state.symbol);
  const ref = Core.refPrice(q);
  const asks = q.ask || [];
  const bids = q.bid || [];
  const maxVol = Math.max(1, ...[...asks, ...bids].map((x) => Number(x.volume) || 0));
  const askSum = asks.reduce((s, x) => s + (Number(x.volume) || 0), 0);
  const bidSum = bids.reduce((s, x) => s + (Number(x.volume) || 0), 0);
  const total = askSum + bidSum;
  if (total > 0) {
    const buyPct = (bidSum / total) * 100;
    const ratio = ((bidSum - askSum) / total) * 100;
    $("m-dp-buy").style.width = `${buyPct.toFixed(1)}%`;
    $("m-dp-sell").style.width = `${(100 - buyPct).toFixed(1)}%`;
    $("d-ratio").textContent = `委比 ${ratio >= 0 ? "+" : ""}${ratio.toFixed(1)}%`;
    $("d-ratio").className = `right num ${ratio >= 0 ? "up" : "down"}`;
  } else {
    $("d-ratio").textContent = "委比 --";
    $("m-dp-buy").style.width = $("m-dp-sell").style.width = "50%";
  }
  // 左买右卖，从最优价开始。缺档保留占位，单边盘口也能按行比较。
  const columns = [bids, asks].map((levels, side) => {
    const rows = Array.from({ length: 5 }, (_, index) => {
      const item = levels[index];
      const width = (item?.volume || 0) / maxVol * 100;
      const color = item ? Core.colorClass(item.price, ref) : "muted";
      return `<div class="depth-row ${side ? "sell" : "buy"}">
        <div class="d-bar" style="width:${width}%"></div>
        <span class="k">${side ? "卖" : "买"}${index + 1}</span>
        <span class="val num ${color}">${Core.fmtPrice(item?.price, digits)}</span>
        <span class="vol num">${Core.fmtVol(item?.volume)}</span>
      </div>`;
    });
    return `<div><div class="book-head"><span>${side ? "卖价" : "买价"}</span><span>挂单量</span></div>
      ${rows.join("")}</div>`;
  });
  body.innerHTML = `<div class="depth-mid num ${Core.colorClass(q.last, ref)}">${Core.fmtPrice(q.last, digits)}</div>
    <div class="depth-columns">${columns.join("")}</div>`;
}

/* ---------- 报价头渲染 ---------- */
function renderQuote() {
  const q = state.quote;
  if (!q) return;
  const digits = getDigits(state.symbol);
  const ref = Core.refPrice(q);
  const cls = Core.colorClass(q.last, ref);
  const chg = ref != null ? q.last - ref : null;
  const pct = ref ? (chg / ref * 100) : null;
  $("k-last").textContent = Core.fmtPrice(q.last, digits);
  $("k-last").className = `big num ${cls}`;
  $("k-chg").textContent = chg == null ? "--" : `${Core.fmtSigned(chg, digits)}  ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
  $("k-chg").className = `chg num ${cls}`;
  $("k-open").textContent = Core.fmtPrice(q.open, digits);
  $("k-high").textContent = Core.fmtPrice(q.high, digits);
  $("k-low").textContent = Core.fmtPrice(q.low, digits);
  $("k-preclose").textContent = Core.fmtPrice(ref, digits);
  $("k-vol").textContent = Core.fmtVol(q.volume);
  $("k-oi").textContent = Core.fmtVol(q.open_interest);
  const b1 = q.bid && q.bid[0], a1 = q.ask && q.ask[0];
  $("ds-bid").textContent = b1 ? `${Core.fmtPrice(b1.price, digits)} · ${Core.fmtVol(b1.volume)}` : "--";
  $("ds-ask").textContent = a1 ? `${Core.fmtPrice(a1.price, digits)} · ${Core.fmtVol(a1.volume)}` : "--";
  $("ds-last").textContent = Core.fmtPrice(q.last, digits);
  $("ds-last").className = `num ${cls}`;
  if (state.screen === "depth") renderDepth();
  refreshMobileMarkLines();
}

/* ---------- 决策渲染 ---------- */
function renderDecision(d) {
  $("dd-alert").textContent = $("dc-alert").textContent = DecisionControls.status(d);
  $("dd-dir").closest(".dc-card").classList.toggle("dp-history", !!d?.blocked_reason);
  $("dd-bar-l").parentElement.classList.toggle("hidden", !d?.data_ok);
  document.querySelector(".dcq-bar").classList.toggle("hidden", !d?.data_ok);
  $("dd-factors").innerHTML = DecisionControls.factorTable(d);
  if (!d || d.pending) {
    for (const id of ["dd-dir", "dd-score", "dd-entry", "dd-stop", "dd-t1", "dd-t2", "dd-lots", "dd-risk", "dd-whycount",
                      "dc-dir", "dc-score", "dc-entry", "dc-stop", "dc-t1", "dc-t2"])
      $(id).textContent = "--";
    $("dd-dir").className = "d muted";
    // 旧版 WebView 不支持 replaceChildren，不能让清空依据中断后续订阅。
    $("dd-why").textContent = "";
    $("dd-bar-l").style.width = "50%";
    document.querySelector(".dcq-bar .l").style.width = "50%";
    $("dc-quick").classList.add("hidden");
    $("dc-caret").textContent = "›";
    refreshMobileMarkLines();
    return;
  }
  const digits = getDigits(state.symbol);
  const cls = d.blocked_reason ? "muted" : d.direction === "做多" ? "up" : d.direction === "做空" ? "down" : "amber";
  $("dd-dir").textContent = (d.blocked_reason ? "历史 · " : "") + d.direction;
  $("dd-dir").className = "d " + cls;
  $("dd-score").textContent = `多 ${d.score_long} · 空 ${d.score_short} · 分差 ${Math.abs(d.score_long - d.score_short)}`;
  const total = Math.max(1, (d.score_long || 0) + (d.score_short || 0));
  $("dd-bar-l").style.width = `${((d.score_long || 0) / total * 100).toFixed(1)}%`;
  updateSymbolHeaders();

  for (const [id, key] of [["dd-entry", "entry"], ["dd-stop", "stop"], ["dd-t1", "target1"], ["dd-t2", "target2"]]) {
    $(id).textContent = d[key] == null ? "待信号" : Core.fmtPrice(d[key], digits);
  }
  const unavailable = d.blocked_reason ? "暂停计算" : (d.data_ok ? "待信号" : "数据不足");
  $("dd-lots").textContent = d.contracts == null ? unavailable : `${d.contracts} 手`;
  $("dd-risk").textContent = d.risk_amount == null ? unavailable : `¥${Core.fmtPrice(d.risk_amount, 2)} (${d.risk_percent}%)`;
  $("dd-whycount").textContent = `评估依据 · ${(d.rationale || []).length} 条`;
  $("dd-why").innerHTML = (d.rationale || []).map((r) => `<li>${Core.escapeHTML(r)}</li>`).join("") || "<li>暂无触发依据</li>";
  refreshMobileMarkLines();
}

function renderQuickPanel(d) {
  const digits = getDigits(state.symbol);
  const cls = d.blocked_reason ? "muted" : d.direction === "做多" ? "up" : d.direction === "做空" ? "down" : "amber";
  $("dc-dir").textContent = (d.blocked_reason ? "历史 · " : "") + d.direction;
  $("dc-dir").className = "d " + cls;
  $("dc-score").textContent = `${d.mode_label || ""} · 多 ${d.score_long} · 空 ${d.score_short}`;
  const total = Math.max(1, (d.score_long || 0) + (d.score_short || 0));
  document.querySelector(".dcq-bar .l").style.width = `${((d.score_long || 0) / total * 100).toFixed(1)}%`;
  for (const [id, key] of [["dc-entry", "entry"], ["dc-stop", "stop"], ["dc-t1", "target1"], ["dc-t2", "target2"]]) {
    $(id).textContent = d[key] == null ? "待信号" : Core.fmtPrice(d[key], digits);
  }
}

/* ---------- 数据请求 ---------- */
async function loadKline() {
  if (!state.symbol) return;
  const reqId = ++state.klineReq;
  const sym = state.symbol;
  try {
    const d = await Core.fetchJSON(`/api/v1/kline/${encodeURIComponent(sym)}?period=${state.period}&count=180`, null, 45000);
    if (reqId !== state.klineReq || sym !== state.symbol) return;
    state.kline = d.bars || [];
    if (!state.kline.length) {
      clearKline();
      $("ko-time").textContent = "暂无K线";
      return;
    }
    renderKline();
  } catch (e) {
    if (reqId === state.klineReq && sym === state.symbol) $("ko-time").textContent = "K线加载失败";
  }
}

async function loadDecision() {
  if (!state.symbol) {
    state.decision = null;
    renderDecision(null);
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
    renderDecision(d.pending ? null : d);
    if (!d.pending) renderQuickPanel(d);
  } catch (e) {
    if (reqId !== state.decisionReq || symbol !== state.symbol) return;
    state.decision = null;
    renderDecision(null);
    DecisionControls.renderMeta(null, `评估不可用：${e.message}`);
  }
}
window.addEventListener("decisionprofilechange", () => {
  state.decision = null;
  renderDecision(null);
  loadDecision();
});

async function loadInstruments(keyword = "", forceRefresh = false) {
  state.searchSeq = (state.searchSeq || 0) + 1;
  const reqSeq = state.searchSeq;
  state.instrumentsLoading = true;
  clearTimeout(state.instRetryTimer);
  if (forceRefresh) showToast("正在从天勤服务器刷新最新合约…", 1600);
  try {
    const kw = (keyword || "").trim();
    const params = new URLSearchParams();
    if (kw) params.set("keyword", kw);
    // 带搜索词时默认跨全市场搜索，避免之前选中的交易所标签把搜索结果滤空
    if (!kw && state.exchange) params.set("exchange", state.exchange);
    if (forceRefresh) params.set("refresh", "true");
    const d = await Core.fetchJSON(`/api/v1/instruments${params.toString() ? `?${params}` : ""}`);
    if (reqSeq !== state.searchSeq) return;
    state.catalogReady = true;
    state.instruments = d.items || [];
    if (!kw && !state.exchange && state.instruments.length) {
      state.allInstruments = state.instruments;
      updateSymbolHeaders();
      renderIndexCards();
      renderWatchlist();
    }
    renderSearch();
  } catch (e) {
    if (reqSeq !== state.searchSeq) return;
    $("resultlist").innerHTML = `<div class="watch-row"><div class="l"><div class="cd">正在连接天勤服务器查询合约（${Core.escapeHTML(e.message)}），2秒后自动重试…</div></div></div>`;
    state.instRetryTimer = setTimeout(() => {
      loadInstruments($("search").value.trim(), false);
    }, 2000);
  } finally {
    if (reqSeq === state.searchSeq) state.instrumentsLoading = false;
  }
}

async function loadStatus() {
  try {
    const st = await Core.fetchJSON("/api/v1/status");
    const badge = $("sb-state");
    const ok = !!st.connected;
    badge.className = `conn-badge ${ok ? "ok" : (st.error ? "err" : "")}`;
    $("sb-state-text").textContent = ok ? "已连接" : (st.error ? "异常" : "连接中");
    $("me-account").textContent = "账户 " + (st.account || "--");
    $("me-conn-info").textContent = ok ? "已连接 · 点此重连 ›" : "未连接 · 点此重连 ›";
    if (st.version) {
      $("me-ver").textContent = `V${st.version}`;
      $("login-ver").textContent = `V${st.version}`;
    }

    const prevReady = state.catalogReady;
    const prevComplete = state.catalogComplete;
    state.catalogReady = !!st.catalog_ready;
    state.catalogComplete = !!st.catalog_complete;
    const futuresCount = Number(st.futures_count || 0);
    const catalogUpgraded = (state.catalogComplete && !prevComplete)
      || (state.catalogComplete && futuresCount > 0 && futuresCount !== state.lastFuturesCount);
    if (futuresCount > 0) state.lastFuturesCount = futuresCount;

    const tip = $("catalog-tip");
    if (st.catalog_loading) {
      tip.classList.remove("hidden");
      tip.textContent = `合约目录后台同步中${st.catalog_progress ? `（${st.catalog_progress}）` : ""}，主流品种与行情已可用…`;
    } else if (st.catalog_ready) {
      tip.classList.add("hidden");
    }

    if (((state.catalogReady && !prevReady) || catalogUpgraded) && !state.instrumentsLoading) {
      loadInstruments($("search").value.trim(), false);
    }
  } catch {}
}

/* ---------- WebSocket ---------- */
function initWS() {
  const updateLive = Core.liveChartUpdater(state, loadKline, renderKline);
  state.wsClient = new Core.MarketWS({
    onQuote: (symbol, data) => {
      state.prevPrice[symbol] = state.quotes[symbol] ? state.quotes[symbol].last : null;
      state.quotes[symbol] = data;
      updateWatchPrice(symbol, data);
      updateIndexCard(symbol, data);
      if (symbol === state.symbol) {
        // 新合约首笔报价到达时，补算先前因缺少行情而挂起的评估。
        const firstQuote = !state.quote;
        state.quote = data;
        renderQuote();
        if (firstQuote && state.decision?.pending) loadDecision();
        if (state.screen === "kline") updateLive(data);
      }
    },
  });
  syncSubscriptions();
  state.wsClient.connect();
}

/* ---------- 合约切换 & 自选 ---------- */
function clearKline() {
  state.kline = [];
  state.klineReq++;
  for (const id of ["ko-time", "ko-o", "ko-h", "ko-l", "ko-c", "ko-ma"]) $(id).textContent = "--";
  // 保留 ECharts 的轴、缩放和事件，清除上一合约的数据和计划线。
  state.chart?.setOption({ xAxis: { data: [] }, series: [
    { data: [], markLine: { data: [] } }, { data: [] }, { data: [] }, { data: [] },
  ] });
  state.subChart?.setOption({ xAxis: [{ data: [] }, { data: [] }], series: [] }, { replaceMerge: ["series"] });
}

function resetSymbolView() {
  clearKline();
  state.quote = state.quotes[state.symbol] || null;
  state.decision = null;
  DecisionControls.renderMeta(null, state.symbol ? "等待当前合约行情…" : "请先选择合约");
  renderDecision(null);
  for (const id of ["k-last", "k-chg", "k-open", "k-high", "k-low", "k-preclose",
                    "k-vol", "k-oi", "ds-bid", "ds-ask", "ds-last"]) $(id).textContent = "--";
  $("k-last").className = "big num muted";
  $("k-chg").className = "chg num muted";
  $("k-chg").textContent = state.symbol ? "等待当前合约行情…" : "请先选择合约";
  renderDepth();
  if (state.quote) renderQuote();
  $("screen-decision").scrollTop = 0;
}

function switchSymbol(symbol, metaItem = null) {
  if (!symbol) return;
  if (metaItem) state.watchlistMeta[symbol] = metaItem;
  if (symbol === state.symbol) { showScreen("kline"); return; }
  state.symbol = symbol;
  if (state.watchlist.includes(symbol)) {
    try { localStorage.setItem("mobileSymbol", symbol); } catch {}
  }
  resetSymbolView();
  syncSubscriptions();
  // showScreen 统一负责空图表的首次加载，避免切换时发两次相同请求。
  showScreen("kline");
  loadDecision();
}

async function toggleWatch() {
  if (!state.symbol) return;
  if (state.watchlist.includes(state.symbol)) {
    await removeWatch(state.symbol);
  } else {
    await addWatch(state.symbol, getInstrument(state.symbol));
    renderSearch();
  }
}

/* ---------- 登录 ---------- */
async function checkAuth() {
  try {
    const auth = await Core.fetchJSON("/api/v1/auth", null, 8000);
    if (!auth.configured) {
      $("screen-login").classList.remove("hidden");
      $("login-error").textContent = "";
      return false;
    }
    $("me-account").textContent = "账户 " + auth.account;
    $("screen-login").classList.add("hidden");
    return true;
  } catch (e) {
    $("screen-login").classList.remove("hidden");
    $("login-error").textContent = "后端启动中，" + e.message;
    return false;
  }
}

async function saveLogin() {
  const account = $("login-account").value.trim(), password = $("login-password").value;
  if (!account || !password) { $("login-error").textContent = "账号与密码不能为空"; return; }
  $("login-save").disabled = true;
  $("login-error").textContent = "正在登录…";
  try {
    const body = await Core.fetchJSON("/api/v1/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account, password }),
    });
    $("login-error").textContent = "";
    $("screen-login").classList.add("hidden");
    $("me-account").textContent = "账户 " + (body.account || "--");
    $("login-account").value = "";
    $("login-password").value = "";
    loadStatus(); loadKline(); loadDecision(); loadInstruments($("search").value.trim(), false);
    if (state.wsClient) state.wsClient.connect();
    setTimeout(loadStatus, 1200);
    setTimeout(loadStatus, 3200);
  } catch (e) {
    $("login-error").textContent = e.message;
  } finally {
    $("login-save").disabled = false;
  }
}

async function logout() {
  try { await fetch("/api/v1/auth", { method: "DELETE" }); } catch {}
  $("screen-login").classList.remove("hidden");
  $("login-error").textContent = "已退出登录";
  loadStatus();
}

/* ---------- 周期与偏好设置 ---------- */
function periodLabel(p) {
  return (Core.PERIODS.find((x) => x.p === p) || Core.PERIODS[1]).label;
}
function syncPeriodUi() {
  $("me-period").textContent = periodLabel(state.period) + " ›";
  document.querySelectorAll("#ptabs button").forEach((x) =>
    x.classList.toggle("active", Number(x.dataset.p) === state.period));
}
function setPeriod(p) {
  if (!Core.PERIODS.some((x) => x.p === p)) return;
  if (p === state.period) return;
  clearKline();
  state.period = p;
  try { localStorage.setItem("klinePeriod", String(p)); } catch {}
  syncPeriodUi();
  if (state.screen === "kline") loadKline();
}
function syncPlanUi() {
  $("k-plan-btn").classList.toggle("active", state.showPlanLines);
  $("me-plan").textContent = (state.showPlanLines ? "已开启" : "已关闭") + " ›";
}
function togglePlanLines() {
  state.showPlanLines = !state.showPlanLines;
  try { localStorage.setItem("mobilePlanLines", state.showPlanLines ? "1" : "0"); } catch {}
  syncPlanUi();
  refreshMobileMarkLines();
}

function closeHelpSheet() {
  $("sheet-mask").classList.add("hidden");
  $("sheet-help").classList.add("hidden");
}

let toastTimer = null;
function showToast(text, duration = 2800) {
  let toast = $("app-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "app-toast";
    toast.className = "toast";
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), duration);
}

function updateClock() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const info = Core.getTradingSessionInfo(d);
  $("sb-time").textContent = `${hh}:${mm} · ${info.label}`;
}

/* ---------- 事件绑定 ---------- */
document.querySelectorAll("#tabbar .tab").forEach((t) =>
  t.addEventListener("click", () => showScreen(t.dataset.s)));

$("ptabs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  setPeriod(Number(b.dataset.p));
});

$("subtabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sub]"); if (!b) return;
  state.subIndicator = b.dataset.sub;
  try { localStorage.setItem("mobileSubInd", state.subIndicator); } catch {}
  document.querySelectorAll("#subtabs [data-sub]").forEach((x) =>
    x.classList.toggle("active", x.dataset.sub === state.subIndicator));
  renderKline();
});

$("expand-indicators").addEventListener("click", (event) => {
  indicatorFocus = !indicatorFocus;
  $("screen-kline").classList.toggle("indicator-focus", indicatorFocus);
  event.currentTarget.textContent = indicatorFocus ? "还原布局" : "放大副图";
  event.currentTarget.setAttribute("aria-pressed", String(indicatorFocus));
  $("screen-kline").scrollTop = 0;
  state.chart.resize();
  state.subChart.resize();
  renderKline();
});

$("k-plan-btn").addEventListener("click", togglePlanLines);
$("me-plan-row").addEventListener("click", togglePlanLines);

$("btn-dc").addEventListener("click", () => {
  const quick = $("dc-quick");
  quick.classList.toggle("hidden");
  const open = !quick.classList.contains("hidden");
  $("dc-caret").textContent = open ? "⌄" : "›";
  if (open && !state.decision) loadDecision();
});

$("wl-edit-btn").addEventListener("click", () => {
  state.editWatchlist = !state.editWatchlist;
  renderWatchlist();
});

let searchComposing = false;
$("search").addEventListener("compositionstart", () => { searchComposing = true; });
$("search").addEventListener("compositionend", () => {
  searchComposing = false;
  const kw = $("search").value.trim();
  $("search-clear").classList.toggle("hidden", !kw);
  if (kw) resetFilterChips();
  clearTimeout(state.searchTimer);
  loadInstruments(kw, false);
});
$("search").addEventListener("input", () => {
  const kw = $("search").value.trim();
  $("search-clear").classList.toggle("hidden", !kw);
  if (searchComposing) return;
  if (kw) resetFilterChips();
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => loadInstruments(kw, false), 180);
});
$("search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    const kw = $("search").value.trim();
    if (kw) resetFilterChips();
    clearTimeout(state.searchTimer);
    loadInstruments(kw, false);
  }
});
$("search-clear").addEventListener("click", () => {
  $("search").value = "";
  $("search-clear").classList.add("hidden");
  loadInstruments("", false);
});
$("inst-refresh").addEventListener("click", () => {
  loadInstruments($("search").value.trim(), true);
});

$("ex-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#ex-tabs button").forEach((x) => x.classList.remove("active"));
  b.classList.add("active");
  state.exchange = b.dataset.ex || "";
  loadInstruments($("search").value.trim());
});

$("sec-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#sec-tabs button").forEach((x) => x.classList.remove("active"));
  b.classList.add("active");
  state.sector = b.dataset.sector || "";
  renderSearch();
});

async function triggerReconnect() {
  showToast("正在刷新行情连接…");
  try { await Core.fetchJSON("/api/v1/reconnect", { method: "POST" }); } catch {}
  if (state.wsClient) state.wsClient.forceReconnect();
  setTimeout(loadStatus, 1500);
}

$("sb-state").addEventListener("click", triggerReconnect);
$("me-reconnect-row").addEventListener("click", triggerReconnect);
$("sb-time").addEventListener("click", () => {
  const d = new Date();
  const days = ["日", "一", "二", "三", "四", "五", "六"];
  const info = Core.getTradingSessionInfo(d);
  showToast(`${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 星期${days[d.getDay()]}\n当前时段：${info.label}\n日盘 09:00-11:30 · 13:30-15:00\n夜盘 21:00-02:30`);
});

$("login-save").addEventListener("click", saveLogin);
$("login-password").addEventListener("keydown", (e) => { if (e.key === "Enter") saveLogin(); });
$("logout").addEventListener("click", logout);
$("me-period-row").addEventListener("click", () => {
  const idx = Core.PERIODS.findIndex((x) => x.p === state.period);
  setPeriod(Core.PERIODS[(idx + 1) % Core.PERIODS.length].p);
});
$("me-help").addEventListener("click", () => {
  $("sheet-mask").classList.remove("hidden");
  $("sheet-help").classList.remove("hidden");
});
$("sheet-close").addEventListener("click", closeHelpSheet);
$("sheet-mask").addEventListener("click", closeHelpSheet);
$("login-register").addEventListener("click", () => window.open("https://www.tqsdk.com", "_blank"));

// 顶部下拉刷新手势（行情页 & 决策页）
for (const screenId of ["screen-quotes", "screen-decision"]) {
  const el = $(screenId);
  let pullY = 0;
  el.addEventListener("touchstart", (e) => {
    pullY = el.scrollTop === 0 ? e.touches[0].clientY : 0;
  }, { passive: true });
  el.addEventListener("touchend", (e) => {
    if (pullY && e.changedTouches[0].clientY - pullY > 85 && el.scrollTop === 0) {
      showToast("正在刷新数据…", 1400);
      loadStatus();
      if (screenId === "screen-decision") loadDecision();
      else loadInstruments($("search").value.trim());
    }
    pullY = 0;
  }, { passive: true });
}

window.navigateBack = function () {
  if (state.screen === "kline" && indicatorFocus) {
    $("expand-indicators").click();
    return true;
  }
  if (state.screen === "depth") { showScreen("kline"); return true; }
  if (state.screen === "kline" || state.screen === "decision" || state.screen === "me") {
    showScreen("quotes");
    return true;
  }
  return false;
};

window.addEventListener("resize", () => {
  state.chart && state.chart.resize();
  state.subChart && state.subChart.resize();
});

/* ---------- 启动与省电节流轮询 ---------- */
(async function init() {
  initCharts();
  updateSymbolHeaders();
  renderIndexCards();
  renderWatchlist();
  renderRecentSearches();
  syncPeriodUi();
  syncPlanUi();
  document.querySelectorAll("#subtabs [data-sub]").forEach((x) =>
    x.classList.toggle("active", x.dataset.sub === state.subIndicator));
  showScreen("quotes");
  updateClock();
  setInterval(updateClock, 15000);

  await checkAuth();
  $("app-main").classList.remove("hidden");
  await loadWatchlistFromServer();
  loadStatus();
  setTimeout(loadStatus, 1500);
  setTimeout(loadStatus, 3500);
  loadInstruments("", false);
  if (state.symbol) {
    loadKline();
    loadDecision();
  }
  initWS();

  // 按当前可见页面 + 交易时段智能节流，避免后台/休市无谓耗电
  let tick = 0;
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    tick += 1;
    const active = Core.getTradingSessionInfo().active;
    if (tick % 3 === 0) loadStatus();
    if (state.screen === "kline" && (active ? tick % 6 === 0 : tick % 18 === 0)) loadKline();
    const needDecision = state.screen === "decision"
      || (state.screen === "kline" && !$("dc-quick").classList.contains("hidden"));
    if (needDecision && (active ? tick % 2 === 0 : tick % 6 === 0)) loadDecision();
  }, 5000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      loadStatus();
      if (state.screen === "kline") loadKline();
      if (state.screen === "decision") loadDecision();
    }
  });
})();
