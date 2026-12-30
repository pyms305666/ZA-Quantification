"""同步共享核心文件到 Android Chaquopy 目录（唯一事实源：仓库根目录）。

用法：
  python tools/sync_mobile_core.py
  python tools/sync_mobile_core.py --check   # 仅检查不写入（漂移返回退出码 1）
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOBILE = ROOT / "mobile-app" / "app" / "src" / "main" / "python"

# 双端完全一致的共享核心清单（零分叉）
SHARED_FILES = [
    "VERSION",
    "config.py",
    "services.py",
    "mobile_api.py",
    "api/__init__.py",
    "api/http.py",
    "api/websocket.py",
    "market/__init__.py",
    "market/cache.py",
    "market/decision_profiles.py",
    "market/evaluator.py",
    "market/validation_snapshot.py",
    "market/indicators.py",
    "market/model.py",
    "market/processor.py",
    "tq/__init__.py",
    "tq/client.py",
    "tq/instruments.py",
    "tq/subscriber.py",
    "static/core-client.js",
    "static/decision-controls.js",
    "static/decision-controls.css",
]


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def collect_shared_files() -> list[str]:
    rels = list(SHARED_FILES)
    for base in (ROOT, MOBILE):
        tqdiff_dir = base / "tqdiff"
        if tqdiff_dir.is_dir():
            for p in sorted(tqdiff_dir.glob("*.py")):
                rel = f"tqdiff/{p.name}"
                if rel not in rels:
                    rels.append(rel)
    return rels


def sync(check_only: bool = False) -> int:
    rels = collect_shared_files()
    changed = 0
    for rel in rels:
        src = ROOT / rel
        dst = MOBILE / rel
        if not src.exists():
            print(f"[MISSING SRC] {rel}")
            changed += 1
            continue
        if dst.exists() and _sha256(src) == _sha256(dst):
            continue
        changed += 1
        if check_only:
            print(f"[DRIFT] {rel}")
        else:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            print(f"[SYNCED] {rel}")
    if check_only:
        print("检查通过：双端核心完全一致" if changed == 0 else f"发现 {changed} 项漂移")
        return 1 if changed else 0
    print(f"同步完成：共更新 {changed} 个文件")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="仅检查漂移，不写入文件")
    args = parser.parse_args()
    return sync(check_only=args.check)


if __name__ == "__main__":
    sys.exit(main())
