/* Own-app browser tests with synthetic API fixtures; never connects to a trading account. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const {execFileSync} = require("node:child_process");
const {chromium} = require("playwright-core");
const root = path.resolve(__dirname,"../..");
const fixtures = JSON.parse(execFileSync(process.env.QA_PYTHON || "python", ["-c", `
import json
from config import RiskConfig
from market.decision_profiles import profile_catalog, PROFILES
from market.evaluator import evaluate
from tests.test_decision_profiles import INSTRUMENT,NOW,history,fresh_quote
from market.indicators import macd
import math
closes = [round(100 + 10 * math.sin(i * .3 + 4.32), 2) for i in range(60)]
stale = evaluate(INSTRUMENT,dict(fresh_quote(),timestamp=NOW-3600000),history(),RiskConfig(),"short",NOW)
bars = history()[300]
offset = 3300 - bars[-1]["close"]
for bar in bars:
    for key in ("open", "high", "low", "close"):
        bar[key] = round(bar[key] + offset)
print(json.dumps(dict(stale=stale, bars=bars, closes=closes, macd=macd(closes), catalog=profile_catalog(RiskConfig()),results={m:evaluate(INSTRUMENT,fresh_quote(),history(),RiskConfig(),m,NOW) for m in PROFILES})))
`], {cwd:root, encoding:"utf8"}));

async function check(browser, mobile) {
  const staticRoot = path.join(root,mobile?"mobile-app/app/src/main/python/static":"static");
  let fail = false, expired = false;
  // 人为扣住新合约两个响应，确定性验证切换中的画面及并发请求。
  const pendingKline = [], pendingDecision = [];
  const dir = path.join(root, process.env.QA_DIR || "build/qa");
  fs.mkdirSync(dir, {recursive:true});
  const calls = [];
  const server = http.createServer((req,res) => {
    const url = new URL(req.url,"http://localhost");
    const json = (body,status=200) => { if(res.destroyed) return; res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(body)); };
    if(url.pathname === "/api/v1/decision-profiles") return json(fixtures.catalog);
    if(url.pathname === "/api/v1/watchlist") return json({
      symbols:["SHFE.rb2705"],
      items:[{symbol:"SHFE.rb2705",instrument:{symbol:"SHFE.rb2705",exchange:"SHFE",instrument_id:"rb2705",name:"螺纹钢2705",price_tick:1,volume_multiple:10},quote:{
        last:3300,pre_close:3298,volume:12345,
        bid:Array.from({length:5},(_,i)=>({price:3299-i,volume:50+i})),
        ask:Array.from({length:5},(_,i)=>({price:3301+i,volume:70+i})),
      }}],
    });
    if(url.pathname.startsWith("/api/v1/kline/")) {
      if(url.pathname.endsWith("au2706")) return pendingKline.push(json);
      return json({bars:fixtures.bars});
    }
    if(url.pathname.startsWith("/api/v1/decision/")) {
      if(url.pathname.endsWith("au2706")) return pendingDecision.push(json);
      if(expired) return json(fixtures.stale);
      const q = Object.fromEntries(url.searchParams); calls.push(q);
      if(fail) return json({detail:"界面测试：模拟断网"},503);
      const d = {...fixtures.results[q.mode]};
      d.risk_budget = Math.min(Number(q.max_loss_per_trade),Number(q.account_equity)*Number(q.risk_percent)/100);
      if(d.risk_budget < 1) {d.contracts=0;d.risk_amount=0;d.risk_percent=0;}
      if(q.mode === "medium") return setTimeout(()=>json(d),400);
      return json(d);
    }
    if(url.pathname==="/api/v1/instruments") return json({items:[
      {symbol:"SHFE.rb2705",exchange:"SHFE",instrument_id:"rb2705",name:"螺纹钢2705",price_tick:1,volume_multiple:10},
      {symbol:"SHFE.au2706",exchange:"SHFE",instrument_id:"au2706",name:"黄金2706",price_tick:0.02,volume_multiple:1000},
    ]});
    if(url.pathname.startsWith("/api/")) return json({configured:true,account:"界面测试",connected:true,
      catalog_ready:true,catalog_complete:true,route:"C 直连版",bars:[],data:null,pending:true,items:[],instruments:[],symbols:[],total:0});
    const relative = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/static\//,"");
    const file = path.resolve(staticRoot,relative);
    if(!file.startsWith(staticRoot+path.sep) || !fs.existsSync(file)) {res.writeHead(404);return res.end();}
    const mime = {".js":"application/javascript",".css":"text/css",".html":"text/html"}[path.extname(file)] || "application/octet-stream";
    res.writeHead(200,{"content-type":mime+"; charset=utf-8"});res.end(fs.readFileSync(file));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const context = await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1366,height:768}});
  // 复现 V1962A 上的 WebView 83，确保切换合约时清空旧数据和发送预览订阅都能完成。
  if (mobile) await context.addInitScript(() => {
    delete Element.prototype.replaceChildren;
    delete Array.prototype.at;
  });
  const page = await context.newPage();
  const errors=[]; page.on("pageerror",error=>errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    if(mobile) await page.locator('.tab[data-s="decision"]').click();
    await page.waitForFunction(()=>document.querySelector('#decision-metadata').textContent.includes('短线 ·'));
    const period = await page.evaluate(()=>state.period);
    const result = await page.evaluate(closes => {
      const m = Core.calcMACD(closes);
      const base = 1800000000000;
      const merged = [-1, 299, 300, 301, 899].map(seconds => {
        const bars = [{datetime:base, close:100, high:101, low:99}];
        Core.mergeLiveQuoteIntoKline(bars, {last:108,timestamp:base+seconds*1000}, 300);
        return bars[0].close;
      });
      return {merged, macd:[m.dif[closes.length-1],m.dea[closes.length-1],m.hist[closes.length-1]], flat:Core.calcRSI(Array(60).fill(100))[59]};
    }, fixtures.closes);
    assert.deepEqual(result.merged,[100,108,100,100,100]);
    result.macd.forEach((v,i)=>assert.ok(Math.abs(v-fixtures.macd[i])<1e-10));
    assert.equal(result.flat,50);
    assert.equal(await page.locator(".dp-factors tbody tr").count(),4);
    if (!mobile) {
      // 两侧均从最优价开始，防止恢复旧的卖五到卖一顺序后错配同排档位。
      assert.deepEqual(await page.locator(".buy .d-price").allTextContents(),
        ["3,299", "3,298", "3,297", "3,296", "3,295"]);
      assert.deepEqual(await page.locator(".sell .d-price").allTextContents(),
        ["3,301", "3,302", "3,303", "3,304", "3,305"]);

      // 搜索框独立于结果栏，快捷键应同时恢复合约列表和宽度调节柄。
      assert.ok(await page.isHidden("#sidebar"));
      await page.keyboard.press("/");
      await page.waitForSelector("#contract-list");
      await page.waitForSelector("#resizer-left");
      assert.equal(await page.evaluate(() => document.activeElement.id), "search");
      await page.keyboard.press("Escape");
      await page.click("#toggle-left");
      // 暮光靛布局把盘口与评估放在图表下方，收起后应释放纵向空间。
      const bounds = await page.locator("#chart").boundingBox();
      const depth = await page.locator("#depth").boundingBox();
      const decision = await page.locator("#decision").boundingBox();
      assert.ok(depth.y >= bounds.y + bounds.height && depth.x + depth.width <= decision.x);
      await page.click("#toggle-right");
      assert.ok((await page.locator("#chart").boundingBox()).height > bounds.height);
      await page.click("#toggle-right");
      await page.waitForFunction(() => chart.getHeight() === $("chart").clientHeight
        && chart.getWidth() === $("chart").clientWidth);

      // 放大只改变网格和坐标轴，原柱值、时间窗口和底栏状态必须保持。
      const readMacd = () => page.evaluate(() => {
        const opt = chart.getOption();
        return {
          bars: opt.series.find(s => s.name === "MACD").data.map(bar => bar?.value),
          zoom: opt.dataZoom.map(z => [z.start, z.end]),
          axis: opt.series.find(s => s.name === "DIF").yAxisIndex,
        };
      });
      const normal = await readMacd();
      await page.click("#expand-indicators");
      assert.deepEqual(await readMacd(), { ...normal, axis: 4 });
      assert.ok(await page.isHidden("#right-panel"));
      for (const indicator of ["kdj", "rsi"]) {
        await page.click('[data-ind="' + indicator + '"]');
        assert.equal(await page.evaluate(() => chart.getOption().yAxis[4].show), false);
      }
      await page.click('[data-ind="macd"]');
      await page.click("#expand-indicators");
      assert.deepEqual(await readMacd(), normal);
      assert.ok(await page.isVisible("#right-panel"));
    }
    await page.screenshot({path:path.join(dir,mobile?"mobile-normal.png":"desktop-normal.png")});
    if (mobile) {
      // 在真实应用页面切换图表，验证放大前后双指缩放的时间范围保持同步。
      await page.click('.tab[data-s="quotes"]');
      await page.screenshot({path:path.join(dir,"mobile-quotes.png")});
      await page.click('.tab[data-s="kline"]');
      await page.waitForFunction(() => state.chart.getWidth() === $("k-chart").clientWidth && state.kline.length);
      await page.click('[data-sub="vol"]');
      assert.deepEqual(await page.evaluate(() => state.subChart.getOption().series.map(s=>s.name)), ["成交量","持仓量"]);
      await page.screenshot({path:path.join(dir,"mobile-kline.png")});
      await page.click('[data-sub="macd"]');
      await page.evaluate(() => state.chart.dispatchAction({type:"dataZoom",start:55,end:95}));
      await page.click("#expand-indicators");
      assert.equal(await page.evaluate(() => state.subChart.getOption().series.find(s=>s.name==="MACD").yAxisIndex),1);
      await page.screenshot({path:path.join(dir,"mobile-expanded.png")});
      for (const sub of ["kdj","rsi","macd"]) await page.click('[data-sub="'+sub+'"]');
      await page.evaluate(() => window.navigateBack());
      assert.equal(await page.getAttribute("#expand-indicators","aria-pressed"),"false");
      assert.deepEqual(await page.evaluate(() => [state.chart,state.subChart].map(c => {
        const zoom = c.getOption().dataZoom[0];
        return [zoom.start,zoom.end];
      })), [[55,95],[55,95]]);
      await page.click(".depth-strip");
      assert.deepEqual(await page.locator(".depth-row.sell .k").allTextContents(), ["卖1","卖2","卖3","卖4","卖5"]);
      await page.screenshot({path:path.join(dir,"mobile-depth.png")});
      await page.click('.tab[data-s="decision"]');
    }
    expired=true;
    await page.evaluate(()=>loadDecision());
    const alert = page.locator(mobile?"#dd-alert":"#decision-body .dp-alert");
    assert.match(await alert.textContent(),/行情过期/);
    assert.ok(await alert.evaluate(el=>el.getBoundingClientRect().bottom < innerHeight));
    assert.match(await page.locator(mobile?"#dd-dir":"#dc-direction").textContent(),/历史/);
    await page.screenshot({path:path.join(dir,mobile?"mobile-stale.png":"desktop-stale.png")});
    if(!mobile) {
      await page.locator(".dp-factors").scrollIntoViewIfNeeded();
      await page.screenshot({path:path.join(dir,"desktop-factors.png")});
    }
    if(!await page.locator(".dp-warn-box").evaluate(el=>el.open)) await page.locator(".dp-warn-box summary").click();
    await page.locator(".dp-meta-details summary").click();
    await page.evaluate(()=>loadDecision());
    assert.equal(await page.locator("#decision-metadata details[open]").count(),2);
    expired=false;
    await page.evaluate(()=>loadDecision());

    // 验证正式评估返回的当前市场状态与同档历史样本，避免将信号覆盖率误读为命中率。
    const validation = page.locator(".dp-validation");
    const {market_state:market, validation:study} = fixtures.results.short;
    assert.match(await page.locator(".dp-market").textContent(), /不代表预测概率/);
    assert.equal(await page.locator(".dp-market strong").textContent(), `${market.period} · ${market.label}`);
    assert.equal(await validation.evaluate(el=>el.open), false);
    await page.locator(".dp-validation summary").click();
    await page.evaluate(()=>loadDecision());
    assert.equal(await validation.evaluate(el=>el.open), true);
    assert.equal(await validation.locator(".dp-sample").count(), study.local?.n ? 2 : 1);
    const overall = validation.locator(".dp-sample").last();
    const {hits,signals,n} = study.overall;
    assert.equal(await overall.locator("tbody tr:first-child td:last-child").textContent(), (100*hits/signals).toFixed(1)+"%");
    assert.ok((await overall.locator(".dp-coverage").textContent()).includes((100*signals/n).toFixed(1)+"%"));
    await validation.evaluate(el=>el.scrollIntoView({block:"center"}));
    assert.ok(await validation.evaluate(el=>el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({path:path.join(dir,mobile?"mobile-validation.png":"desktop-validation.png")});

    // 未覆盖本品种时只显示总样本。无做空信号显示空值，旧接口不产生残留面板。
    await page.evaluate(()=>DecisionControls.renderMeta({...state.decision, validation:{
      ...state.decision.validation, local:null,
      overall:{n:10,signals:5,hits:3,long:5,long_hits:3,short:0,short_hits:0},
    }}));
    assert.equal(await validation.locator(".dp-sample").count(),1);
    assert.equal(await validation.locator("tbody tr:last-child td:last-child").textContent(),"—");
    await page.evaluate(()=>DecisionControls.renderMeta({data_ok:true}));
    assert.equal(await page.locator(".dp-validation, .dp-market").count(),0);

    const horizons = {ultra:"15分钟", short:"2个交易日", medium:"15个交易日", long:"40个交易日"};
    for(const [mode, horizon] of Object.entries(horizons)) {
      await page.locator(`[data-mode="${mode}"]`).click();
      await page.waitForFunction(m=>state.decision?.mode === m,mode);
      assert.equal(await page.evaluate(()=>state.period),period,"mode must not change chart period");
      assert.equal((await page.locator(".dp-horizon").textContent()).replace(/\s/g,""),"预测"+horizon);
      assert.equal(await validation.evaluate(el=>el.open),false,"new mode resets validation details");
    }
    await page.locator('[data-mode="ultra"]').click();
    await page.locator('.dp-settings summary').click();
    await page.locator('[name="max_loss_per_trade"]').fill("0.01");
    await page.locator('.dp-form button').click();
    await page.waitForFunction(()=>state.decision?.contracts===0);
    assert.equal(calls.at(-1).max_loss_per_trade,"0.01");
    assert.match(await page.locator('#decision-metadata').textContent(),/建议 0 手/);
    await page.locator('[data-mode="short"]').click();
    await page.locator('.dp-settings summary').click();
    assert.equal(await page.locator('[name="max_loss_per_trade"]').inputValue(),"900");
    await page.locator('[data-mode="ultra"]').click();
    await page.reload();
    if(mobile) await page.locator('.tab[data-s="decision"]').click();
    await page.waitForFunction(()=>state.decision?.mode === "ultra");
    await page.locator('.dp-settings summary').click();
    assert.equal(await page.locator('[name="max_loss_per_trade"]').inputValue(),"0.01");
    await page.locator('[data-mode="medium"]').click();
    await page.locator('[data-mode="long"]').click();
    await page.waitForFunction(()=>state.decision?.mode === "long");
    await page.waitForTimeout(500); // deliberately let the old synthetic response arrive
    assert.equal(await page.evaluate(()=>state.decision.mode),"long");
    if(mobile) {
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth+1),"mobile must not overflow horizontally");
    }
    if(mobile) await page.evaluate(()=>{showScreen("kline"); $("btn-dc").click();});
    await page.evaluate(()=>switchSymbol("SHFE.au2706",{symbol:"SHFE.au2706",name:"黄金2706",price_tick:0.02}));
    // 旧版桌面在等待图表时不会请求决策，旧版手机会发起两次图表请求。
    for(let i=0;i<50 && !(pendingKline.length && pendingDecision.length);i++) await page.waitForTimeout(20);
    assert.equal(pendingKline.length,1);
    assert.equal(pendingDecision.length,1);
    if(mobile) {
      assert.equal(await page.evaluate(() => state.wsClient.previewSymbol), "SHFE.au2706");
      for(const id of ["k-last","dc-entry","dd-entry","dd-lots","ko-c","ds-last"]) {
        assert.equal(await page.locator("#"+id).textContent(),"--",id);
      }
      assert.equal(await page.evaluate(()=>state.chart.getOption().series[0].data.length),0);
      await page.screenshot({path:path.join(dir,"mobile-chart-switch.png")});
      await page.locator('.tab[data-s="decision"]').click();
    }
    await page.screenshot({path:path.join(dir,mobile?"mobile-switch.png":"desktop-switch.png")});
    pendingKline[0]({bars:[]});
    pendingDecision[0]({pending:true,message:"等待新合约"});
    await page.waitForFunction(()=>state.decision?.pending);
    if(mobile) {
      assert.equal(await page.locator("#dd-entry").textContent(),"--");
      await page.waitForFunction(()=>$("ko-time").textContent === "暂无K线");
    }
    await page.evaluate(()=>switchSymbol("SHFE.rb2705"));
    await page.waitForFunction(()=>state.decision?.mode==="long");
    fail=true;
    await page.evaluate(()=>loadDecision());
    assert.match(await page.locator('#decision-metadata').textContent(),/模拟断网/);
    assert.equal(await page.evaluate(()=>state.decision),null);
    if(mobile) assert.equal(await page.locator('#dd-entry').textContent(),"--");
    assert.deepEqual(errors,[]);
    console.log(`PASS ${mobile?"mobile 390px":"desktop"}: horizons, market state, historical validation, independent chart, per-mode save/reload, latest response, zero lots, stale clearing`);
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}
(async()=>{
  const browser=await chromium.launch({channel:process.env.QA_BROWSER || "msedge",headless:true});
  try { await check(browser,false);await check(browser,true); }
  finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
