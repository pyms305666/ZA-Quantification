"""重新生成双端内置精简合约表（tqdiff/builtin_symbols.py，含 expire_datetime 与 trading_time）。

用法：
    python tools/build_builtin_symbols.py --src dist/.tqsdk/symbol_file.json.gz
"""

from __future__ import annotations

import argparse
import re
import sys
import time
from collections import defaultdict
from pathlib import Path

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_PROJECT_ROOT))

from tqdiff import symbol_index  # noqa: E402

DOMESTIC_EXCHANGES = ("SHFE", "DCE", "CZCE", "CFFEX", "INE", "GFEX")
RECORD_FIELDS = (
    "symbol",
    "exchange",
    "instrument_id",
    "name",
    "kind",
    "expired",
    "price_tick",
    "volume_multiple",
    "expire_rest_days",
    "expire_datetime",
    "trading_time",
)


def product_of(instrument_id: str) -> str:
    match = re.match(r"[A-Za-z]+", instrument_id or "")
    return match.group(0) if match else instrument_id or ""


def group_records(symbols: dict[str, dict]) -> dict[tuple[str, str], list[dict]]:
    now = time.time()
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for sym, rec in symbols.items():
        if sym.upper().startswith("KQD."):
            continue
        if rec.get("kind") != "FUTURE" or rec.get("expired"):
            continue
        if not symbol_index.FUTURE_SYMBOL_RE.match(sym):
            continue
        exp = rec.get("expire_datetime")
        if exp is not None and float(exp) <= now:
            continue
        exchange = rec.get("exchange")
        if exchange not in DOMESTIC_EXCHANGES:
            continue
        groups[(exchange, product_of(rec.get("instrument_id", "")))].append(rec)
    return groups


def build_builtin(symbols: dict[str, dict], top: int) -> dict[str, dict]:
    def key(rec):
        return rec.get("expire_rest_days") if rec.get("expire_rest_days") is not None else 9999

    builtin: dict[str, dict] = {}
    for recs in group_records(symbols).values():
        recs.sort(key=key)
        for rec in recs[:top]:
            builtin[rec["symbol"]] = rec
    return builtin


def _render_py(builtin: dict[str, dict]) -> str:
    generated_at = time.strftime("%Y-%m-%d", time.localtime())
    lines = [
        f'"""内置精简合约目录（兜底使用，生成日期：{generated_at}）——由 tools/build_builtin_symbols.py 生成。',
        '',
        '用途：首次启动后台下载完整目录期间，先用当前主流未过期国内期货让搜索与自选秒可用；',
        '完整目录下载完成后会自动替换本表并刷新前端列表。',
        '"""',
        '',
        'BUILTIN_SYMBOLS: dict = {',
    ]
    for sym in sorted(builtin):
        rec = builtin[sym]
        lines.append(f"    {sym!r}: {{")
        for field in RECORD_FIELDS:
            value = rec.get(field)
            if isinstance(value, bool):
                rendered = "True" if value else "False"
            elif isinstance(value, float):
                rendered = repr(round(value, 6))
            elif value is None:
                rendered = "None"
            else:
                rendered = repr(value)
            lines.append(f"        {field!r}: {rendered},")
        lines.append("    },")
    lines.append("}")
    return "\n".join(lines) + "\n"


def load_symbols(src: Path | None) -> dict[str, dict]:
    if src is not None:
        if not src.exists():
            raise SystemExit(f"找不到指定目录文件：{src}")
        if src.suffix == ".gz":
            return symbol_index.index_from_gzip_file(src)
        return symbol_index.index_from_file(src)
    for candidate in (
        _PROJECT_ROOT / "dist" / ".tqsdk" / "symbol_file.json.gz",
        _PROJECT_ROOT / ".tqsdk" / "symbol_file.json.gz",
        _PROJECT_ROOT / ".tqsdk" / "symbol_file.json",
    ):
        if candidate.exists():
            if candidate.suffix == ".gz":
                return symbol_index.index_from_gzip_file(candidate)
            return symbol_index.index_from_file(candidate)
    raise SystemExit("未找到本机目录缓存文件，请通过 --src 指定 symbol_file.json 或 .gz。")


def main() -> None:
    parser = argparse.ArgumentParser(description="重新生成双端内置精简合约表")
    parser.add_argument("--src", type=Path, default=None, help="完整目录文件路径（.json 或 .json.gz）")
    parser.add_argument("--out", type=Path, default=_PROJECT_ROOT / "tqdiff" / "builtin_symbols.py", help="输出文件路径")
    parser.add_argument("--top", type=int, default=3, help="每个品种保留的近期未过期合约数量")
    args = parser.parse_args()

    print("流式解析完整目录中…", flush=True)
    symbols = load_symbols(args.src)
    print(f"完整目录共 {len(symbols)} 条记录", flush=True)

    builtin = build_builtin(symbols, args.top)
    content = _render_py(builtin)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(content, encoding="utf-8")
    print(f"已生成 {args.out}（{len(builtin)} 个最新未过期合约，{args.out.stat().st_size // 1024} KB）", flush=True)


if __name__ == "__main__":
    main()
