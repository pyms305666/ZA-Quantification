"""统一配置与凭据管理（桌面端与 Android 端共用同一份实现，零分叉）。

加载顺序（后者覆盖前者）：
  1. ``config.json``（可用环境变量 ``TQ_GATEWAY_CONFIG`` 指定）
  2. 本地凭据存储：
     - 桌面端：优先 Windows 凭据管理器（keyring），文件只存账号；不可用或 ``TQ_GATEWAY_KEYRING=off`` 时回退文件。
     - Android 端（Chaquopy）：存放在 App 私有目录 ``<filesDir>/.tqsdk/credentials.json``。
  3. 环境变量 ``TQ_ACCOUNT`` / ``TQ_PASSWORD``（优先级最高）
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

try:
    import keyring  # 桌面端可选依赖；Android 端未安装时自动回退私有文件存储
except ImportError:  # pragma: no cover
    keyring = None

KEYRING_SERVICE = "ZAQuant"


@dataclass
class TqSdkConfig:
    account: str = ""
    password: str = ""

    @property
    def complete(self) -> bool:
        return bool(self.account and self.password)


@dataclass
class ServerConfig:
    host: str = "127.0.0.1"
    port: int = 8000
    log_level: str = "info"


@dataclass
class RiskConfig:
    """决策系统的资金与风险参数。

    金额和权益比例取更严格值；手数向下取整，一手超出预算时为 0。
    """

    account_equity: float = 50_000.0
    max_loss_per_trade: float = 900.0
    risk_percent: float = 1.8
    max_contracts: int = 10


@dataclass
class Config:
    tqsdk: TqSdkConfig = field(default_factory=TqSdkConfig)
    server: ServerConfig = field(default_factory=ServerConfig)
    risk: RiskConfig = field(default_factory=RiskConfig)


def app_version() -> str:
    """读取项目唯一版本号（VERSION 文件），桌面与移动端共用。"""
    candidates = [
        Path(getattr(sys, "_MEIPASS", "")) / "VERSION",
        Path(__file__).resolve().parent / "VERSION",
        Path("VERSION"),
    ]
    for path in candidates:
        try:
            if path.is_file():
                value = path.read_text(encoding="utf-8").strip()
                if value:
                    return value
        except OSError:
            continue
    return "1.6.0"


def _mobile_files_dir() -> Optional[Path]:
    """Android（Chaquopy）环境下返回 App 私有可写目录；桌面端返回 None。"""
    try:
        from java import jclass  # type: ignore[import-not-found]
        value = jclass("java.lang.System").getProperty("za.filesdir")
        if value:
            return Path(value)
    except Exception:
        pass
    env = os.environ.get("TQ_MOBILE_FILES_DIR")
    if env:
        return Path(env)
    return None


def _default_config_path() -> Path:
    override = os.environ.get("TQ_GATEWAY_CONFIG")
    if override:
        return Path(override).expanduser()
    mobile_dir = _mobile_files_dir()
    if mobile_dir is not None:
        return mobile_dir / "config.json"
    return Path("config.json")


def _credentials_path() -> Path:
    """本地凭据文件路径（git 已忽略 .tqsdk/）。"""
    override = os.environ.get("TQ_GATEWAY_CREDENTIALS")
    if override:
        return Path(override).expanduser()
    mobile_dir = _mobile_files_dir()
    if mobile_dir is not None:
        return mobile_dir / ".tqsdk" / "credentials.json"
    return Path(".tqsdk/credentials.json")


def _watchlist_path() -> Path:
    """本地持久化自选合约路径（桌面 .tqsdk/watchlist.json，Android App 私有目录）。"""
    override = os.environ.get("TQ_GATEWAY_WATCHLIST")
    if override:
        return Path(override).expanduser()
    mobile_dir = _mobile_files_dir()
    if mobile_dir is not None:
        return mobile_dir / ".tqsdk" / "watchlist.json"
    return Path(".tqsdk/watchlist.json")


def load_watchlist() -> list[str]:
    """读取本机持久化保存的自选合约列表（去重保序）；未保存过返回空列表。"""
    path = _watchlist_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = raw.get("symbols", []) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
    seen: set[str] = set()
    out: list[str] = []
    for sym in items:
        s = str(sym or "").strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


def save_watchlist(symbols: list[str]) -> Path:
    """持久化保存自选合约列表到本地（原子替换，避免写入中断损坏）。"""
    import time as _time
    path = _watchlist_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    seen: set[str] = set()
    clean: list[str] = []
    for sym in symbols or []:
        s = str(sym or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean.append(s)
    tmp = path.with_suffix(".tmp")
    payload = {"symbols": clean, "updated_at": round(_time.time(), 3)}
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
    return path


def _keyring_enabled() -> bool:
    """桌面端 keyring 可用且未被显式关闭时启用；Android 端不启用。"""
    if _mobile_files_dir() is not None:
        return False
    if str(os.environ.get("TQ_GATEWAY_KEYRING", "")).strip().lower() == "off":
        return False
    return keyring is not None


def load_saved_credentials() -> tuple[str, str]:
    """读取本地保存的天勤凭据；无凭据或解析失败返回空串。"""
    path = _credentials_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "", ""
    if not isinstance(data, dict):
        return "", ""
    account = str(data.get("account", "")).strip()
    stored_password = str(data.get("password", ""))
    if _keyring_enabled() and account:
        try:
            vault_password = keyring.get_password(KEYRING_SERVICE, account)
        except Exception:
            vault_password = None
        if vault_password:
            return account, vault_password
    if stored_password:
        if _keyring_enabled() and account:
            try:
                keyring.set_password(KEYRING_SERVICE, account, stored_password)
                path.write_text(
                    json.dumps({"account": account}, ensure_ascii=False),
                    encoding="utf-8",
                )
            except Exception:
                pass
        return account, stored_password
    return account, ""


def save_credentials(account: str, password: str) -> Path:
    """保存天勤凭据（登录界面保存时调用）。"""
    path = _credentials_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    clean_account = account.strip()
    if _keyring_enabled() and clean_account:
        try:
            keyring.set_password(KEYRING_SERVICE, clean_account, password)
            path.write_text(
                json.dumps({"account": clean_account}, ensure_ascii=False),
                encoding="utf-8",
            )
            return path
        except Exception:
            pass
    path.write_text(
        json.dumps({"account": clean_account, "password": password}, ensure_ascii=False),
        encoding="utf-8",
    )
    return path


def clear_credentials() -> None:
    """清除本地保存的天勤凭据（退出登录时调用）。"""
    path = _credentials_path()
    try:
        account, _ = load_saved_credentials()
        if _keyring_enabled() and account:
            try:
                keyring.delete_password(KEYRING_SERVICE, account)
            except Exception:
                pass
        if path.exists():
            path.unlink()
    except OSError:
        pass


def load_config(path: Path | None = None) -> Config:
    config = Config()
    config_path = path or _default_config_path()
    if config_path.exists():
        try:
            raw = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise RuntimeError(f"配置文件 {config_path} 无法解析：{error}") from error
        tqsdk = raw.get("tqsdk", {})
        config.tqsdk.account = str(tqsdk.get("account", "")).strip()
        config.tqsdk.password = str(tqsdk.get("password", ""))
        server = raw.get("server", {})
        config.server.host = str(server.get("host", config.server.host)).strip()
        config.server.port = int(server.get("port", config.server.port))
        config.server.log_level = str(server.get("log_level", config.server.log_level))
        risk = raw.get("risk", {})
        config.risk.account_equity = float(risk.get("account_equity", config.risk.account_equity))
        config.risk.max_loss_per_trade = float(risk.get("max_loss_per_trade", config.risk.max_loss_per_trade))
        config.risk.risk_percent = float(risk.get("risk_percent", config.risk.risk_percent))
        config.risk.max_contracts = int(risk.get("max_contracts", config.risk.max_contracts))
    saved_account, saved_password = load_saved_credentials()
    if saved_account and saved_password:
        config.tqsdk.account, config.tqsdk.password = saved_account, saved_password
    config.tqsdk.account = os.environ.get("TQ_ACCOUNT", config.tqsdk.account).strip()
    config.tqsdk.password = os.environ.get("TQ_PASSWORD", config.tqsdk.password)
    return config
