"""桌面端与手机端核心代码漂移检查（双端 C 路线零分叉门禁）。

用法：
  python tools/check_core_drift.py             # 报告模式：打印漂移表，恒定 exit 0
  python tools/check_core_drift.py --strict    # 严格模式：存在漂移时 exit 1
"""

from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

from sync_mobile_core import MOBILE, ROOT, collect_shared_files

EXPECTED_DRIFT: dict[str, str] = {}


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--strict", action="store_true",
                        help="存在预期外漂移时以退出码 1 结束（可接 CI）")
    args = parser.parse_args()

    rels = collect_shared_files()
    unexpected = 0
    width = max(len(r) for r in rels)
    print(f"{'文件':<{width}}  状态        说明")
    print("-" * (width + 46))
    for rel in rels:
        a, b = ROOT / rel, MOBILE / rel
        if not a.exists() and not b.exists():
            continue
        if a.exists() and not b.exists():
            reason = EXPECTED_DRIFT.get(rel, "未同步（请运行 python tools/sync_mobile_core.py）")
            tag = "仅桌面端" if rel in EXPECTED_DRIFT else "仅桌面端!"
            if rel not in EXPECTED_DRIFT:
                unexpected += 1
            print(f"{rel:<{width}}  {tag:<10}  {reason}")
            continue
        if b.exists() and not a.exists():
            reason = EXPECTED_DRIFT.get(rel, "未留档")
            tag = "仅手机端!" if rel not in EXPECTED_DRIFT else "仅手机端"
            if rel not in EXPECTED_DRIFT:
                unexpected += 1
            print(f"{rel:<{width}}  {tag:<10}  {reason}")
            continue
        same = sha256_of(a) == sha256_of(b)
        if same:
            print(f"{rel:<{width}}  一致")
        else:
            reason = EXPECTED_DRIFT.get(rel)
            if reason is None:
                unexpected += 1
                reason = "未同步（请运行 python tools/sync_mobile_core.py）"
            print(f"{rel:<{width}}  分叉        {reason}")

    print("-" * (width + 46))
    if unexpected:
        print(f"预期外漂移：{unexpected} 项 —— 请运行 python tools/sync_mobile_core.py")
    else:
        print("无预期外漂移")
    return 1 if (args.strict and unexpected) else 0


if __name__ == "__main__":
    sys.exit(main())
