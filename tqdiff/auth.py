"""DIFF 路线认证与静态数据获取。

流程：
1. OAuth 密码模式登录 auth.shinnytech.com 换 access_token + refresh_token；
2. 名称服务 api.shinnytech.com/ns 用 token 换行情 WebSocket 地址（mdurl）；
3. 合约目录从 openmd 静态合约服务 latest.json 一次性拉取并落盘为轻量 SQLite 索引（7 天缓存）。
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any, Callable, Optional

import requests
import urllib3.exceptions

AUTH_BASE = os.getenv("TQ_AUTH_URL", "https://auth.shinnytech.com")
NS_URL = "https://api.shinnytech.com/ns"
SYMBOL_FILE_URL = os.getenv("TQ_INS_URL", "https://openmd.shinnytech.com/t/md/symbols/latest.json")
OAUTH_CLIENT = {"client_id": "shinny_tq", "client_secret": "be30b9f4-6862-488a-99ad-21bde0400081"}
SYMBOL_CACHE_TTL = 7 * 24 * 3600.0  # 合约目录缓存有效期：7 天


class DiffAuthError(RuntimeError):
    """认证 / 名称服务 / 合约文件获取失败。"""


class DiffAuthCredentialsError(DiffAuthError):
    """账号或密码无效（HTTP 401/403），避免高频死循环轰炸认证接口。"""


def _headers(access_token: str) -> dict:
    return {
        "User-Agent": "ZAQuant-diff/2.0",
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
        "Authorization": f"Bearer {access_token}",
    }


def login(account: str, password: str) -> dict:
    """OAuth 密码模式登录天勤认证服务，换取访问令牌与刷新令牌。"""
    if not account or not password:
        raise DiffAuthCredentialsError("未配置天勤账号/密码（请在界面登录或配置 config.json）")
    data = {
        "grant_type": "password",
        "username": account,
        "password": password,
        **OAUTH_CLIENT,
    }
    url = f"{AUTH_BASE}/auth/realms/shinnytech/protocol/openid-connect/token"
    try:
        response = requests.post(url, data=data, timeout=30)
    except requests.RequestException as error:
        raise DiffAuthError(f"认证服务连接失败：{error}") from error
    if response.status_code in (401, 403):
        raise DiffAuthCredentialsError(f"天勤账号或密码错误（HTTP {response.status_code}），请重新输入")
    if response.status_code != 200:
        raise DiffAuthError(f"天勤登录失败（HTTP {response.status_code}），请检查网络或账号")
    content = json.loads(response.content)
    return {"access_token": content["access_token"], "refresh_token": content.get("refresh_token", "")}


def refresh_login(refresh_token: str) -> dict:
    """用 refresh_token 静默续期访问令牌；失败抛 DiffAuthError 由上层回退密码登录。"""
    if not refresh_token:
        raise DiffAuthError("缺少 refresh_token")
    data = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        **OAUTH_CLIENT,
    }
    url = f"{AUTH_BASE}/auth/realms/shinnytech/protocol/openid-connect/token"
    try:
        response = requests.post(url, data=data, timeout=20)
    except requests.RequestException as error:
        raise DiffAuthError(f"令牌刷新连接失败：{error}") from error
    if response.status_code != 200:
        raise DiffAuthError(f"令牌刷新失败（HTTP {response.status_code}）")
    content = json.loads(response.content)
    return {
        "access_token": content["access_token"],
        "refresh_token": content.get("refresh_token", refresh_token),
    }


def get_md_url(access_token: str) -> str:
    """名称服务：用 access_token 换行情 WebSocket 地址（stock=true 带 K 线历史）。"""
    try:
        response = requests.get(
            NS_URL,
            params={"stock": "true", "backtest": "false"},
            headers=_headers(access_token),
            timeout=30,
        )
    except requests.RequestException as error:
        raise DiffAuthError(f"名称服务连接失败：{error}") from error
    if response.status_code != 200:
        raise DiffAuthError(f"名称服务失败（HTTP {response.status_code}）")
    content = json.loads(response.content)
    md_url = content.get("mdurl")
    if not md_url:
        raise DiffAuthError(f"名称服务未返回行情地址：{content}")
    return md_url


def _cache_path() -> Path:
    override = os.getenv("TQ_GATEWAY_CACHE")
    if override:
        return Path(override) / "symbol_file.json"
    mobile_dir = _mobile_files_dir()
    if mobile_dir is not None:
        return mobile_dir / ".tqsdk" / "symbol_file.json"
    return Path(".tqsdk") / "symbol_file.json"


def _mobile_files_dir() -> Path | None:
    try:
        from java import jclass  # type: ignore[import-not-found]
        value = jclass("java.lang.System").getProperty("za.filesdir")
        if value:
            return Path(value)
    except Exception:
        pass
    env = os.getenv("TQ_MOBILE_FILES_DIR")
    if env:
        return Path(env)
    return None


def load_builtin_catalog() -> dict[str, Any]:
    """内置兜底合约目录：下载慢/失败时先让主流品种搜索与自选秒级可用。"""
    try:
        from . import builtin_symbols
        index = getattr(builtin_symbols, "BUILTIN_SYMBOLS", None)
        if isinstance(index, dict):
            return dict(index)
    except Exception:
        pass
    return {}


def load_cached_symbol_file(max_age: float = SYMBOL_CACHE_TTL) -> Optional[dict]:
    """读取有效磁盘索引（优先轻量 SQLite，兼容迁移旧 pickle / JSON 缓存）。"""
    index_path = _index_path()
    from . import symbol_index
    index = symbol_index.load_index(index_path, max_age)
    if index is not None:
        return index
    cache = _cache_path()
    if not cache.exists():
        return None
    try:
        payload = json.loads(cache.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict) or not payload:
        return None
    if time.time() - payload.get("_downloaded_at", 0) < max_age:
        payload.pop("_downloaded_at", None)
        result = {}
        for symbol, entry in payload.items():
            rec = symbol_index.parse_record(symbol, entry)
            if rec is not None:
                result[symbol] = rec
        try:
            symbol_index.save_index(result, _index_path())
        except OSError:
            pass
        return result
    return None


def _index_path() -> Path:
    return _cache_path().with_name("symbol_index.pkl")


def _gz_path() -> Path:
    return _cache_path().with_name("symbol_file.json.gz")


def _part_path() -> Path:
    return _cache_path().with_name("symbol_file.json.part")


def _resume_chunk_size() -> int:
    return 256 * 1024


def download_symbol_file(access_token: str,
                         progress: Optional[Callable[[int, int], None]] = None,
                         on_index_progress: Optional[Callable[[int], None]] = None) -> dict[str, Any]:
    """拉取合约目录（优先 gzip 快路径，失败降级 identity + Range 断点续传）。"""
    from . import symbol_index
    if not _part_path().exists():
        try:
            return _download_gzip_index(access_token, progress, on_index_progress)
        except DiffAuthError as error:
            print(f"[catalog] gzip fast path failed: {error}; fall back to identity resume",
                  flush=True)
    symbols = _download_symbol_file_resume(access_token, progress, on_index_progress)
    symbol_index.save_index(symbols, _index_path())
    lazy = symbol_index.load_sqlite_index(symbol_index.sqlite_path_for(_index_path()), SYMBOL_CACHE_TTL)
    return lazy if lazy is not None else symbols


def _download_gzip_index(access_token: str,
                         progress: Optional[Callable[[int, int], None]],
                         on_index_progress: Optional[Callable[[int], None]]) -> dict[str, Any]:
    """路径 A：全量 GET + gzip 下载 → gzip 流式解析 → 落盘 SQLite 索引。"""
    try:
        response = requests.get(SYMBOL_FILE_URL, headers=_headers(access_token),
                                timeout=(15, 120), stream=True)
    except requests.RequestException as error:
        raise DiffAuthError(f"合约服务下载失败：{error}") from error
    if response.status_code != 200:
        raise DiffAuthError(f"合约服务下载失败（HTTP {response.status_code}）")
    gz_path = _gz_path()
    gz_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = gz_path.with_suffix(".tmp")
    total = int(response.headers.get("content-length") or 0)
    received = 0
    try:
        with tmp.open("wb") as handle:
            for chunk in response.raw.stream(amt=256 * 1024, decode_content=False):
                if not chunk:
                    continue
                handle.write(chunk)
                received += len(chunk)
                if progress is not None:
                    progress(received, total)
        tmp.replace(gz_path)
        from . import symbol_index
        symbols = symbol_index.index_from_gzip_file(gz_path, progress=on_index_progress)
        symbol_index.save_index(symbols, _index_path())
        lazy = symbol_index.load_sqlite_index(symbol_index.sqlite_path_for(_index_path()), SYMBOL_CACHE_TTL)
        return lazy if lazy is not None else symbols
    except (OSError, ValueError, TypeError, urllib3.exceptions.HTTPError) as error:
        raise DiffAuthError(f"合约文件下载失败：{error}") from error
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _load_resume_state(part: Path, etag_file: Path) -> tuple[int, str]:
    if not part.exists():
        return 0, ""
    size = part.stat().st_size
    try:
        etag = etag_file.read_text(encoding="utf-8").strip()
    except OSError:
        etag = ""
    if size <= 0 or not etag:
        return 0, ""
    return size, etag


def _clear_resume_state(part: Path, etag_file: Path) -> None:
    for state_file in (part, etag_file):
        try:
            state_file.unlink(missing_ok=True)
        except OSError:
            pass


def _resume_headers(access_token: str, offset: int, etag: str) -> dict:
    headers = _headers(access_token)
    headers["Accept-Encoding"] = "identity"
    if offset > 0:
        headers["Range"] = f"bytes={offset}-"
        if etag:
            headers["If-Range"] = etag
    return headers


def _parse_content_range(raw: str) -> tuple[Optional[int], int]:
    raw = raw.strip()
    if not raw.startswith("bytes "):
        return None, 0
    body = raw[len("bytes "):]
    if "/" not in body:
        return None, 0
    span, _, total_s = body.rpartition("/")
    try:
        total = int(total_s)
    except ValueError:
        return None, 0
    head = span.split("-", 1)
    if len(head) != 2:
        return None, total
    try:
        return int(head[0]), total
    except ValueError:
        return None, total


def _total_from_416(response) -> int:
    raw = (response.headers.get("content-range") or "").strip()
    if raw.startswith("bytes */"):
        try:
            return int(raw[len("bytes */"):])
        except ValueError:
            return 0
    return 0


def _download_symbol_file_resume(access_token: str,
                                 progress: Optional[Callable[[int, int], None]],
                                 on_index_progress: Optional[Callable[[int], None]]) -> dict[str, Any]:
    """路径 B：identity + Range 断点续传（明文 JSON 落盘 .part，完成后解析并清理）。"""
    from . import symbol_index
    part = _part_path()
    etag_file = Path(str(part) + ".etag")
    part.parent.mkdir(parents=True, exist_ok=True)
    offset, etag = _load_resume_state(part, etag_file)
    print(f"[catalog] identity path: part_offset={offset} etag={'stored' if etag else 'none'}",
          flush=True)
    total = 0
    response = None
    for attempt in range(2):
        try:
            response = requests.get(SYMBOL_FILE_URL, headers=_resume_headers(access_token, offset, etag),
                                    timeout=(15, 120), stream=True)
        except requests.RequestException as error:
            raise DiffAuthError(f"合约服务下载失败：{error}") from error
        if response.status_code == 416 and attempt == 0:
            remote_total = _total_from_416(response)
            size = part.stat().st_size if part.exists() else 0
            if remote_total and size == remote_total:
                total = remote_total
                response = None
                break
            offset, etag = 0, ""
            continue
        break
    if response is not None and response.status_code not in (200, 206):
        raise DiffAuthError(f"合约服务下载失败（HTTP {response.status_code}）")
    if response is not None:
        encoding = (response.headers.get("content-encoding") or "").strip().lower()
        if encoding not in ("", "identity"):
            raise DiffAuthError(f"合约续传响应带 {encoding} 编码，拒绝续传（服务器行为变化）")
        if response.status_code == 206:
            start, total = _parse_content_range(response.headers.get("content-range") or "")
            if start is not None and start != offset:
                _clear_resume_state(part, etag_file)
                raise DiffAuthError("合约续传起点不匹配（服务器返回区间与本地偏移不一致）")
            mode, received = "ab", offset
            if progress is not None:
                progress(offset, total)
        else:
            offset, mode, received = 0, "wb", 0
            total = int(response.headers.get("content-length") or 0)
        new_etag = (response.headers.get("etag") or "").strip()
        if new_etag:
            try:
                etag_file.write_text(new_etag, encoding="utf-8")
            except OSError:
                pass
        try:
            with part.open(mode) as handle:
                for chunk in response.raw.stream(amt=_resume_chunk_size(), decode_content=False):
                    if not chunk:
                        continue
                    handle.write(chunk)
                    received += len(chunk)
                    if progress is not None:
                        progress(received, total)
        except (OSError, ValueError, TypeError, urllib3.exceptions.HTTPError) as error:
            raise DiffAuthError(f"合约文件下载失败：{error}") from error
    try:
        symbols = symbol_index.index_from_file(part, progress=on_index_progress)
    except (OSError, ValueError, TypeError, symbol_index.ijson.JSONError) as error:
        _clear_resume_state(part, etag_file)
        raise DiffAuthError(f"合约文件解析失败：{error}") from error
    print(f"[catalog] identity download complete: {total} bytes, {len(symbols)} contracts",
          flush=True)
    _clear_resume_state(part, etag_file)
    return symbols


def parse_instrument_record(symbol: str, entry: dict[str, Any]) -> Optional[dict]:
    """静态合约文件条目 → 精简记录（复用 symbol_index.parse_record，单一事实源）。"""
    from . import symbol_index
    return symbol_index.parse_record("", entry)


def parse_kline_row(row: Any) -> Optional[dict]:
    """DIFF K 线原始行 → 标准 K 线 dict（前端/评估器统一消费的形状）。"""
    if isinstance(row, dict):
        values = [row.get(k) for k in
                  ("datetime", "open", "high", "low", "close", "volume", "open_oi", "close_oi")]
    elif isinstance(row, (list, tuple)) and len(row) >= 7:
        values = list(row[:8])
        while len(values) < 8:
            values.append(None)
    else:
        return None
    try:
        datetime_ms = int(values[0]) // 1_000_000
        open_, high, low, close = (float(values[1]), float(values[2]), float(values[3]), float(values[4]))
        volume = float(values[5]) if values[5] is not None else 0.0
        close_oi = float(values[7]) if values[7] is not None else None
    except (TypeError, ValueError):
        return None
    if close != close or open_ != open_:  # NaN
        return None
    return {
        "datetime": datetime_ms,
        "open": open_,
        "high": high,
        "low": low,
        "close": close,
        "volume": volume if volume == volume else 0.0,
        "open_interest": close_oi,
    }
