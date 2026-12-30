"""用本机已归档的五分钟线生成独立回放页，不启动行情服务，不生成盘口或评估。"""
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ARCHIVE = ROOT / "build/za-bridge-20261229/public"
OUT = ROOT / "build/twilight-mobile"
SYMBOL = "DCE.p2705"


def read_bars():
    """核对快照清单，只取 JSONP 中的数据数组，时间保持原快照的北京时间。"""
    compressed = (ARCHIVE / "5" / f"{SYMBOL}.gz").read_bytes()
    source = json.loads((ARCHIVE / "5.json").read_text("utf8"))["files"][SYMBOL]
    if hashlib.sha256(compressed).hexdigest() != source["sha256"]:
        raise ValueError("归档与原快照清单不一致")
    raw = gzip.decompress(compressed)
    rows = json.loads(raw[raw.index(b"["):raw.rindex(b"]") + 1])
    zone = timezone(timedelta(hours=8))
    bars = []
    for row in rows:
        time = datetime.fromisoformat(row["d"]).replace(tzinfo=zone)
        bars.append(dict(datetime=int(time.timestamp() * 1000), open=float(row["o"]),
                         high=float(row["h"]), low=float(row["l"]), close=float(row["c"]),
                         volume=int(row["v"]), open_interest=int(row["p"])))
    return bars


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True, parents=True)
    bars = read_bars()
    # 回放和正式应用共用同一套图表、缩放和指标计算代码。生成时移除联网启动入口，
    # 不改生产页面，也不加载需要访问实时服务的决策组件。
    for mobile in (False, True):
        folder = ROOT / ("mobile-app/app/src/main/python/static" if mobile else "static")
        html = (folder / "index.html").read_text("utf8")
        app = (folder / "app.js").read_text("utf8")
        entry = "(async function init() {" if mobile else "\ninit();"
        if app.count(entry) != 1:
            raise ValueError("启动入口已变化，请检查离线回放适配")
        app = app.split(entry)[0]
        html = html.split('<script src="/static/vendor/echarts.min.js">')[0]
        html = html.replace('<link rel="icon" href="/static/favicon.png">', '')
        for css in ('style.css', 'decision-controls.css'):
            html = html.replace(f'<link rel="stylesheet" href="/static/{css}">',
                                '<style>' + (folder / css).read_text('utf8') + '</style>')
        html = html.replace('<head>', '''<head><meta http-equiv="Content-Security-Policy" content="connect-src 'none'">''')
        html = html.replace('<title>', '<title>历史回放 · ')
        html = html.replace('<body>', '<body>' + (ROOT / 'tools/replay-controls.html').read_text('utf8'))
        target = OUT / ('mobile' if mobile else 'desktop')
        # 单文件可直接移至手机。回放设置仅留在页面，不读写设备上的正式账户偏好。
        scripts = [
            (folder / 'vendor/echarts.min.js').read_text('utf8'),
            (folder / 'core-client.js').read_text('utf8'),
            'const localStorage = {getItem: () => null, setItem: () => {}};',
            app,
            f'const mobile = {json.dumps(mobile)}, bars = {json.dumps(bars)};',
            (ROOT / 'tools/replay-controls.js').read_text('utf8'),
        ]
        for source_code in scripts:
            html += '<script>' + source_code.replace('</script', r'<\/script') + '</script>\n'
        html += '</body></html>'
        target.with_suffix('.html').write_text(html, 'utf8')
    print(SYMBOL, len(bars), 'bars')
