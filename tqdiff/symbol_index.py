"""合约目录精简索引：流式解析 latest.json 并落盘为轻量 SQLite 索引（活跃期货常驻内存，全量按需 O(1) 查库）。

背景：线上 latest.json 约 350MB、24 万条记录，其中活跃国内期货仅 ~600 条。
- 流式解析：ijson 逐条解析并精简字段（保留 trading_time / expire_datetime）；
- 轻量存储：SQLite（symbol_index.sqlite）替代 25MB 整块 pickle；
- 内存常驻：LazyCatalogDict 仅将活跃国内期货常驻 dict 内存（< 1MB，启动 < 15ms），
  对其余 23 万条（期权/过期/外盘）按主键做 O(1) SQLite 点查，彻底消除手机端冷启动卡顿与内存峰值。
"""

from __future__ import annotations

import gzip
import json
import pickle
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

import ijson

FUTURE_SYMBOL_RE = re.compile(r"^[A-Z]+\.[a-zA-Z]{1,3}\d{3,4}$")

# 内存里每条 record 的核心字段
RECORD_FIELDS = ("exchange", "instrument_id", "name", "kind", "expired",
                 "price_tick", "volume_multiple", "expire_rest_days", "trading_time")


def _clean_trading_time(raw: Any) -> dict[str, list[list[str]]]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, list[list[str]]] = {}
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
            out[key] = cleaned
    return out


def parse_record(symbol: str, entry: dict[str, Any]) -> Optional[dict[str, Any]]:
    """静态合约文件条目 → 轻量 record（保留 expire_datetime 与 trading_time）。"""
    if not isinstance(entry, dict) or not entry:
        return None
    instrument_id = str(entry.get("instrument_id") or "")
    exchange = str(entry.get("exchange_id") or "").upper()
    if not instrument_id or not exchange:
        return None
    if instrument_id.upper().startswith(exchange + "."):
        instrument_id = instrument_id[len(exchange) + 1:]
    expire_datetime = entry.get("expire_datetime")
    expire_rest_days: Optional[int] = None
    if expire_datetime:
        try:
            expire_rest_days = max(0, int((float(expire_datetime) - time.time()) // 86400))
        except (TypeError, ValueError):
            expire_rest_days = None
    price_tick = entry.get("price_tick")
    volume_multiple = entry.get("volume_multiple")
    canonical = symbol or f"{exchange}.{instrument_id}"
    return {
        "symbol": canonical,
        "exchange": exchange,
        "instrument_id": instrument_id,
        "name": str(entry.get("ins_name") or entry.get("instrument_name") or ""),
        "kind": str(entry.get("class") or "FUTURE").upper(),
        "expired": bool(entry.get("expired") or False),
        "price_tick": float(price_tick) if price_tick is not None else None,
        "volume_multiple": int(volume_multiple) if volume_multiple is not None else None,
        "expire_rest_days": expire_rest_days,
        "expire_datetime": float(expire_datetime) if expire_rest_days is not None else None,
        "trading_time": _clean_trading_time(entry.get("trading_time")),
    }


def is_useful_future(symbol: str, record: dict[str, Any]) -> bool:
    """是否活跃国内期货合约（供快速常驻内存与合约列表过滤）。"""
    if symbol.upper().startswith("KQD."):
        return False
    if record.get("kind") != "FUTURE":
        return False
    if record.get("expired"):
        return False
    exp = record.get("expire_datetime")
    if exp is not None:
        try:
            if float(exp) <= time.time():
                return False
        except (TypeError, ValueError):
            pass
    return bool(FUTURE_SYMBOL_RE.match(symbol))


class LazyCatalogDict(dict):
    """dict 子类：活跃国内期货常驻内存，其余全量记录走 SQLite 主键按需查询。

    保持 ``isinstance(x, dict)`` 为 True：
    - 遍历/列出活跃期货毫秒级完成（仅遍历 ~600 项而非 24 万项）；
    - ``get(symbol)`` / ``symbol in catalog`` 可命中全部 24 万条记录（并缓存热点查询）。
    """

    def __init__(self, active_records: dict[str, dict[str, Any]], db_path: Path, total_count: int = 0) -> None:
        super().__init__(active_records)
        self._db_path = db_path
        self._total_count = total_count or len(active_records)
        self._lock = threading.Lock()
        self._miss_cache: set[str] = set()
        self._extra_cache: dict[str, dict[str, Any]] = {}

    @property
    def total_count(self) -> int:
        return self._total_count

    def _lookup_db(self, key: str) -> Optional[dict[str, Any]]:
        if not isinstance(key, str) or not self._db_path.exists():
            return None
        with self._lock:
            if key in self._extra_cache:
                return self._extra_cache[key]
            if key in self._miss_cache:
                return None
        try:
            conn = sqlite3.connect(str(self._db_path), timeout=5.0)
            try:
                row = conn.execute("SELECT payload FROM symbols WHERE symbol = ?", (key,)).fetchone()
            finally:
                conn.close()
        except sqlite3.Error:
            return None
        if row is None:
            with self._lock:
                if len(self._miss_cache) < 2048:
                    self._miss_cache.add(key)
            return None
        try:
            record = json.loads(row[0])
        except ValueError:
            return None
        with self._lock:
            if len(self._extra_cache) < 2048:
                self._extra_cache[key] = record
        return record

    def get(self, key: Any, default: Any = None) -> Any:
        found = super().get(key)
        if found is not None:
            return found
        extra = self._lookup_db(key)
        return extra if extra is not None else default

    def __contains__(self, key: object) -> bool:
        if super().__contains__(key):
            return True
        return self._lookup_db(str(key)) is not None

    def __getitem__(self, key: Any) -> Any:
        if super().__contains__(key):
            return super().__getitem__(key)
        extra = self._lookup_db(key)
        if extra is not None:
            return extra
        raise KeyError(key)


def iter_records_from_file(path: Path) -> Iterator[tuple[str, dict[str, Any]]]:
    """用 ijson 流式解析明文 latest.json，逐条 yield (symbol, 精简 record)。"""
    with path.open("rb") as handle:
        for symbol, entry in ijson.kvitems(handle, ""):
            record = parse_record(symbol, entry)
            if record is not None:
                yield symbol, record


def index_from_file(path: Path,
                    progress: Optional[Callable[[int], None]] = None) -> dict[str, dict[str, Any]]:
    """把 latest.json 流式解析为精简 record dict。"""
    result: dict[str, dict[str, Any]] = {}
    count = 0
    for symbol, record in iter_records_from_file(path):
        result[symbol] = record
        count += 1
        if progress is not None and count % 2000 == 0:
            progress(count)
    if progress is not None:
        progress(count)
    return result


def iter_records_from_gzip(path: Path) -> Iterator[tuple[str, dict[str, Any]]]:
    """用 ijson 从 gzip 压缩的 latest.json 流式解析，逐条 yield (symbol, 精简 record)。"""
    with gzip.open(path, "rb") as handle:
        for symbol, entry in ijson.kvitems(handle, ""):
            record = parse_record(symbol, entry)
            if record is not None:
                yield symbol, record


def index_from_gzip_file(path: Path,
                         progress: Optional[Callable[[int], None]] = None) -> dict[str, dict[str, Any]]:
    """把 gzip 压缩的 latest.json 流式解析为精简 record dict（边解压边逐条）。"""
    result: dict[str, dict[str, Any]] = {}
    count = 0
    for symbol, record in iter_records_from_gzip(path):
        result[symbol] = record
        count += 1
        if progress is not None and count % 2000 == 0:
            progress(count)
    if progress is not None:
        progress(count)
    return result


def sqlite_path_for(path: Path) -> Path:
    return path.with_suffix(".sqlite")


def save_sqlite_index(index: dict[str, dict[str, Any]], db_path: Path,
                      downloaded_at: Optional[float] = None) -> None:
    """将合约索引写入轻量 SQLite（原子替换），活跃国内期货单独标记便于启动秒加载。"""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = db_path.with_suffix(".sqlite.tmp")
    if tmp_path.exists():
        tmp_path.unlink(missing_ok=True)
    ts = downloaded_at if downloaded_at is not None else time.time()
    conn = sqlite3.connect(str(tmp_path))
    try:
        conn.execute("PRAGMA journal_mode=OFF")
        conn.execute("PRAGMA synchronous=OFF")
        conn.execute("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)")
        conn.execute(
            "CREATE TABLE symbols ("
            "symbol TEXT PRIMARY KEY, "
            "active_future INTEGER NOT NULL, "
            "payload TEXT NOT NULL)"
        )
        conn.execute("CREATE INDEX idx_active_future ON symbols(active_future) WHERE active_future = 1")
        rows = (
            (
                sym,
                1 if is_useful_future(sym, rec) else 0,
                json.dumps(rec, ensure_ascii=False, separators=(",", ":")),
            )
            for sym, rec in index.items()
            if isinstance(rec, dict)
        )
        conn.executemany("INSERT OR REPLACE INTO symbols(symbol, active_future, payload) VALUES (?, ?, ?)", rows)
        conn.executemany("INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)", [
            ("downloaded_at", str(ts)),
            ("schema_version", "2"),
            ("total_count", str(len(index))),
        ])
        conn.commit()
    finally:
        conn.close()
    tmp_path.replace(db_path)


def load_sqlite_index(db_path: Path, max_age: float) -> Optional[LazyCatalogDict]:
    """加载 SQLite 合约索引：只把活跃国内期货加载进内存（< 1MB），全量按需点查。"""
    if not db_path.exists():
        return None
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
        try:
            meta = dict(conn.execute("SELECT k, v FROM meta").fetchall())
            if meta.get("schema_version") != "2":
                return None
            downloaded_at = float(meta.get("downloaded_at", "0"))
            if time.time() - downloaded_at >= max_age:
                return None
            total_count = int(meta.get("total_count", "0"))
            active: dict[str, dict[str, Any]] = {}
            for sym, payload in conn.execute("SELECT symbol, payload FROM symbols WHERE active_future = 1"):
                active[sym] = json.loads(payload)
            return LazyCatalogDict(active, db_path, total_count=total_count)
        finally:
            conn.close()
    except (sqlite3.Error, OSError, ValueError, TypeError):
        return None


def save_index(index: dict[str, dict[str, Any]], path: Path, downloaded_at: Optional[float] = None) -> None:
    """落盘合约索引：主存储为轻量 SQLite（支持毫秒级冷启动），并自动清理旧大体积 pickle。"""
    ts = downloaded_at if downloaded_at is not None else time.time()
    save_sqlite_index(index, sqlite_path_for(path), downloaded_at=ts)
    # 清理旧版 25MB pickle 文件，释放磁盘空间
    if path.suffix == ".pkl" and path.exists():
        try:
            path.unlink()
        except OSError:
            pass


def load_index(path: Path, max_age: float) -> Optional[dict[str, dict[str, Any]]]:
    """优先加载轻量 SQLite 索引；无 SQLite 时兼容一次性迁移旧 pickle 索引。"""
    db_path = sqlite_path_for(path)
    sqlite_index = load_sqlite_index(db_path, max_age)
    if sqlite_index is not None:
        return sqlite_index
    if not path.exists():
        return None
    try:
        with path.open("rb") as handle:
            payload = pickle.load(handle)
        if not isinstance(payload, dict):
            return None
        if "_index" not in payload and "index" not in payload:
            return None
        downloaded_at = float(payload.get("_downloaded_at", 0))
        if time.time() - downloaded_at >= max_age:
            return None
        index = payload.get("index") or {}
        if not isinstance(index, dict):
            return None
        # 旧 pickle 迁移放到后台线程异步落盘 SQLite，避免升级首次启动卡顿
        def _bg_migrate() -> None:
            try:
                save_sqlite_index(index, db_path, downloaded_at=downloaded_at)
            except (sqlite3.Error, OSError):
                pass
        threading.Thread(target=_bg_migrate, name="sqlite-migrate", daemon=True).start()
        return index
    except (OSError, ValueError, pickle.PickleError, EOFError, AttributeError, TypeError):
        return None
