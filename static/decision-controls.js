/* Shared desktop / Android horizon selection and device-local risk profiles. */
"use strict";
window.DecisionControls = (() => {
  const storageKey = "za-decision-profiles-v1";
  let saved = {}, mode = "short", catalog = null, revision = 0;
  let saveFailed = false;
  try { saved = JSON.parse(localStorage.getItem(storageKey) || "{}"); } catch (_) {}
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) saved = {};
  const profiles = {};
  const inFlight = new Map();
  const host = document.getElementById("decision-controls");
  const metadata = document.getElementById("decision-metadata");
  const fields = {
    account_equity: "账户权益（元）",
    max_loss_per_trade: "单笔亏损上限（元）",
    risk_percent: "单笔亏损上限（%）",
    max_contracts: "最大手数",
  };
  const escape = text => String(text ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
  const selected = () => catalog.profiles.find(p => p.id === mode);

  function validate(raw) {
    const result = {};
    for (const key of Object.keys(fields)) {
      const value = Number(raw[key]);
      const [min, max] = catalog.risk_limits[key];
      if (!Number.isFinite(value) || value < min || value > max || (key === "max_contracts" && !Number.isInteger(value)))
        throw new Error(`${fields[key]}需为${min}至${max}之间的${key === "max_contracts" ? "整数" : "有效数值"}`);
      result[key] = value;
    }
    return result;
  }

  function persist() {
    try { localStorage.setItem(storageKey, JSON.stringify({ mode, profiles })); saveFailed = false; }
    catch (_) { saveFailed = true; }
  }

  function changed() {
    revision++;
    for (const work of inFlight.values()) work.controller.abort();
    inFlight.clear();
    persist();
    render();
    renderMeta(null);
    window.dispatchEvent(new Event("decisionprofilechange"));
  }

  function render() {
    const p = selected(), risk = profiles[mode];
    const budget = Math.min(risk.max_loss_per_trade, risk.account_equity * risk.risk_percent / 100);
    host.innerHTML = `<div class="dp-modes" role="group" aria-label="评估模式">${catalog.profiles.map(x =>
      `<button type="button" data-mode="${escape(x.id)}" aria-pressed="${x.id === mode}" class="${x.id === mode ? "active" : ""}">${escape(x.label)}</button>`).join("")}</div>
      <div class="dp-subrow">
        ${p.prediction_horizon ? `<strong class="dp-horizon">预测 ${escape(p.prediction_horizon)}</strong>` : ""}
        <span class="dp-description">持有 ${escape(p.holding)}</span>
      </div>
      <div class="dp-description">评估周期　${escape(p.periods.join(" / "))}</div>
      <details class="dp-settings"><summary><span>${escape(p.label)}风险设置</span><span class="dp-budget-pill">预算 ¥${budget.toLocaleString("zh-CN")}</span></summary>
      <form class="dp-form">${Object.entries(fields).map(([key, label]) => `<label>${label}<input name="${key}" type="number" inputmode="decimal" min="${catalog.risk_limits[key][0]}" max="${catalog.risk_limits[key][1]}" step="${key === "max_contracts" ? "1" : "any"}" required value="${risk[key]}"></label>`).join("")}
      <p class="dp-description">金额与权益比例取更严格值。本设备分别保存四档参数，图表周期独立选择。</p>
      <p class="dp-error" role="alert"></p><button type="submit">保存本档设置</button></form></details>
      ${saveFailed ? '<p class="dp-error">本次设置已生效，但本地保存失败，重启后需重新设置。</p>' : ""}`;
    host.querySelectorAll("[data-mode]").forEach(button => button.addEventListener("click", () => {
      if (mode === button.dataset.mode) return;
      mode = button.dataset.mode;
      changed();
    }));
    host.querySelector("form").addEventListener("submit", event => {
      event.preventDefault();
      const form = event.currentTarget;
      try { profiles[mode] = validate(Object.fromEntries(new FormData(form))); changed(); }
      catch (error) { form.querySelector(".dp-error").textContent = error.message; }
    });
  }

  // 关键原因永远放在方向前面。折叠区只放补充信息，避免用户漏看。
  function status(d) {
    if (!d || d.pending) return "";
    if (!d.data_ok) return "数据不足 · 暂不评估";
    if (d.blocked_reason) return d.blocked_reason + " · 仅供历史参考，暂停计算手数";
    if (d.contracts === 0) return "一手超过预算 · 建议 0 手";
    return "";
  }

  function factorTable(d) {
    if (!d?.factors) return "";
    return `<table class="dp-factors"><thead><tr><th>评分明细</th><th>多方</th><th>空方</th><th>满分</th></tr></thead>
      <tbody>${d.factors.map(f => `<tr><th>${escape(f.label)}</th><td>${f.long}</td><td>${f.short}</td><td>${f.max}</td></tr>`).join("")}</tbody></table>`;
  }

  // 历史命中率和覆盖率分母不同。没有方向样本时保留空值，避免误报 0%。
  function validationTable(d, open) {
    const v = d.validation;
    if (!v?.overall?.n) return "";
    const rate = (hits, count) => count ? `${(100 * hits / count).toFixed(1)}%` : "—";
    const scope = (title, sample) => `
      <div class="dp-sample">
        <div class="dp-sample-head"><strong>${escape(title)}</strong><span>${sample.n} 个有效时点</span></div>
        <table>
          <thead><tr><th>方向</th><th>命中 / 信号</th><th>命中率</th></tr></thead>
          <tbody>${[["全部", sample.hits, sample.signals], ["做多", sample.long_hits, sample.long],
                    ["做空", sample.short_hits, sample.short]].map(([name, hits, count]) =>
            `<tr><th>${name}</th><td>${hits} / ${count}</td><td>${rate(hits, count)}</td></tr>`).join("")}</tbody>
        </table>
        <div class="dp-coverage">信号覆盖率 ${rate(sample.signals, sample.n)}（${sample.signals} / ${sample.n}）</div>
      </div>`;
    return `<details class="dp-validation"${open ? " open" : ""}>
      <summary>历史方向验证${d.prediction_horizon ? " · " + escape(d.prediction_horizon) : ""}</summary>
      <div class="dp-validation-period">正式规则 · ${escape(v.start)} 至 ${escape(v.end)}</div>
      ${v.local?.n ? scope(v.product + " · 本品种", v.local) : ""}
      ${scope(v.products + " 个品种合计", v.overall)}
      <p>预测期末涨跌与信号同向算命中，平盘算错。覆盖率为给出方向的时点占全部有效时点的比例。</p>
      <p>部分样本的预测区间重叠。历史命中率不代表当前信号的胜率。</p>
    </details>`;
  }

  function renderMeta(d, message) {
    if (!metadata) return;
    if (!d || d.pending) {
      metadata.innerHTML = `<div class="dp-meta-status">${escape(message || (d && d.message) || "正在加载本档评估…")}</div>`;
      return;
    }
    const date = value => value ? new Date(value).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" }) : "未知";
    // 同一合约、档位的轮询沿用用户的展开选择。切换时已经清空 metadata。
    const warnOpen = metadata.querySelector(".dp-warn-box")?.open;
    const detailsOpen = metadata.querySelector(".dp-meta-details")?.open;
    const validationOpen = metadata.querySelector(".dp-validation")?.open;
    const market = d.market_state;
    const stateHtml = d.data_ok && market?.label && Number.isFinite(market.efficiency)
      ? `<div class="dp-market">
          <div><strong>${escape(market.period)} · ${escape(market.label)}</strong>
            <span>路径效率 ${(market.efficiency * 100).toFixed(1)}%</span></div>
          最近 20 段净变动的绝对值占累计涨跌幅度的比例。超过 35% 判为趋势，不代表预测概率。
        </div>`
      : "";
    const warnings = d.warnings || [];
    const warnHtml = warnings.length
      ? `<details class="dp-warn-box"${(warnOpen ?? (warnings.length === 1)) ? " open" : ""}>
           <summary>⚠ ${warnings.length} 条风控提示</summary>
           <div class="dp-warn-list">${warnings.map(x => `<div class="dp-warning">${escape(x)}</div>`).join("")}</div>
         </details>`
      : "";
    const zeroLotHtml = d.contracts === 0
      ? '<div class="dp-zero-lot">建议 0 手：一手超过风险预算，不宜开仓。</div>'
      : "";
    const dataErrHtml = !d.data_ok
      ? `<div class="dp-error">${(d.rationale || []).map(x => `<div>${escape(x)}</div>`).join("")}</div>`
      : "";
    const rows = [
      ["评估档位", `${d.mode_label || ""} · ${d.holding || ""}`],
      ["行情时间", `${date(d.quote_timestamp)}（北京）`],
      ["止损/目标", `${d.atr_period || "--"} ATR×${d.stop_atr || 1.5} · ${d.target1_r || 1.5}R/${d.target2_r || 3}R`],
      ["信号门槛", `评分 ≥${d.min_score || 60} 且多空分差 ≥${d.min_gap || 15}`],
    ];
    for (const bar of d.data_requirements || []) {
      rows.push([bar.period + "末根起点", date(bar.last_start)]);
    }
    if (d.risk_budget != null) {
      rows.push(["风险预算", `¥${d.risk_budget.toLocaleString("zh-CN")} · 一手止损 ¥${d.one_lot_risk == null ? "--" : d.one_lot_risk.toLocaleString("zh-CN")}`]);
    }
    metadata.innerHTML = `${zeroLotHtml}${warnHtml}${dataErrHtml}${stateHtml}${validationTable(d, validationOpen)}
      <details class="dp-meta-details"${detailsOpen ? " open" : ""}>
        <summary>参数与计算说明 · ${escape(d.mode_label || "")} · ${escape(d.holding || "")}</summary>
        <div class="dp-meta-grid">${rows.map(([k, v]) => `<div class="dp-meta-row"><span>${escape(k)}</span><span>${escape(v)}</span></div>`).join("")}</div>
        <div class="dp-disclaimer">预计止损金额按价差计算，不含手续费、滑点与跳空。仅为技术分析参考，不构成投资建议。</div>
      </details>`;
  }

  const ready = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("/api/v1/decision-profiles", { signal: controller.signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || "无法读取评估配置");
      catalog = data;
      mode = data.profiles.some(p => p.id === saved.mode) ? saved.mode : data.default_mode;
      for (const p of data.profiles) {
        try { profiles[p.id] = validate(saved.profiles?.[p.id] || data.risk_defaults); }
        catch (_) { profiles[p.id] = validate(data.risk_defaults); }
      }
      render();
    } catch (error) {
      host.textContent = "评估配置加载失败，请刷新页面重试。";
      throw error;
    } finally { clearTimeout(timeout); }
  })();
  ready.catch(() => {});

  async function request(symbol) {
    await ready;
    const query = new URLSearchParams({ mode, ...profiles[mode] });
    const key = `${symbol}?${query}`;
    if (inFlight.has(key)) return inFlight.get(key).promise;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    const work = { controller };
    work.promise = (async () => {
      try {
        const response = await fetch(`/api/v1/decision/${encodeURIComponent(symbol)}?${query}`, { signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.detail || `HTTP ${response.status}`);
        return data;
      } finally {
        clearTimeout(timeout);
        if (inFlight.get(key) === work) inFlight.delete(key);
      }
    })();
    inFlight.set(key, work);
    return work.promise;
  }

  return { ready, request, renderMeta, status, factorTable, escape, get mode() { return mode; }, get revision() { return revision; } };
})();
