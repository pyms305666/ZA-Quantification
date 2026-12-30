// 只推进到游标指定的历史柱。关闭实时报价与交易计划，不以未来数据补充当前画面。
state.symbol = "DCE.p2705";
state.watchlistMeta[state.symbol] = { symbol: state.symbol, price_tick: 1, name: "棕榈油2705" };
state.period = 300;
state.showPlanLines = false;
state.subIndicator = mobile ? "vol" : "macd";
const cursor = $("cursor");
cursor.max = bars.length;
cursor.value = bars.length - 35;
let timer = null;

function drawFrame() {
  state.kline = bars.slice(0, Number(cursor.value));
  const last = state.kline[state.kline.length - 1];
  $("stamp").textContent = Core.fmtDateTime(last.datetime);
  $("values").textContent = "收 " + last.close + "　量 " + Core.fmtVol(last.volume) + "　仓 " + Core.fmtVol(last.open_interest);
  // 指标从归档起点连续计算。屏幕只展示末段，拖动回放时同步调整可见时间窗。
  if (mobile) {
    renderKline();
    state.chart.dispatchAction({ type: "dataZoom", start: 100 * (1 - 64 / state.kline.length), end: 100 });
  } else {
    renderChart(true);
  }
}

if (mobile) {
  $("app-main").classList.remove("hidden");
  state.kline = bars.slice(0, Number(cursor.value));
  showScreen("kline");
  initCharts();
} else {
  chart.setOption(baseOption);
  // 回放仅提供本档归档，停用实时终端的合约、周期和账户快捷键。
  document.addEventListener("keydown", event => event.stopPropagation(), true);
  new ResizeObserver(() => {
    chart.resize();
    chart.setOption(chartLayout());
  }).observe($("chart"));
}
drawFrame();
if (!mobile) $("expand-indicators").click();

function step() {
  cursor.value = Number(cursor.value) + 1;
  drawFrame();
  if (cursor.value === cursor.max && timer) $("play").click();
}
$("next").onclick = step;
cursor.oninput = drawFrame;
$("play").onclick = () => {
  if (timer) {
    clearInterval(timer);
    timer = null;
  } else {
    if (cursor.value === cursor.max) cursor.value = cursor.min;
    timer = setInterval(step, 650);
  }
  $("play").textContent = timer ? "暂停" : "播放";
};
