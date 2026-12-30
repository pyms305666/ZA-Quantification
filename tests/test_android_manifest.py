"""Android Manifest regression checks for the foreground backend service."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from unittest.mock import patch
import unittest
import xml.etree.ElementTree as ET


ANDROID_NS = "{http://schemas.android.com/apk/res/android}"
MANIFEST_PATH = Path(__file__).parents[1] / "mobile-app" / "app" / "src" / "main" / "AndroidManifest.xml"
JAVA_ROOT = MANIFEST_PATH.parent / "java" / "com" / "zaquant" / "mobile"
BACKEND_SERVICE_PATH = JAVA_ROOT / "BackendService.java"
MAIN_ACTIVITY_PATH = JAVA_ROOT / "MainActivity.java"


class AndroidManifestTests(unittest.TestCase):
    def test_backend_bind_failure_visible_to_startup_page(self):
        # uvicorn 端口冲突会抛出 SystemExit，在隔离线程中也必须留下可读原因。
        module_path = MANIFEST_PATH.parent / "python" / "backend_main.py"
        spec = importlib.util.spec_from_file_location("qa_android_entry", module_path)
        backend = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(backend)
        with patch("mobile_api.run_mobile_server", side_effect=SystemExit(1)), \
                patch.object(backend, "files_dir", return_value="."), \
                patch.object(backend.os, "chdir"), patch.dict(backend.os.environ), \
                patch.object(backend.sys, "path", list(backend.sys.path)), \
                patch.object(backend.asyncio, "new_event_loop"), \
                patch.object(backend.asyncio, "set_event_loop"):
            backend._run_server()
        self.assertIn("8000", backend.last_error())
        self.assertIn("退出码 1", backend.last_error())

    def test_data_sync_foreground_service_has_type_specific_permission(self):
        root = ET.parse(MANIFEST_PATH).getroot()
        permissions = {
            element.get(f"{ANDROID_NS}name")
            for element in root.findall("uses-permission")
        }
        self.assertIn("android.permission.FOREGROUND_SERVICE_DATA_SYNC", permissions)

    def test_lockscreen_keepalive_declares_wakelock_and_lifecycle_guards(self):
        root = ET.parse(MANIFEST_PATH).getroot()
        permissions = {
            element.get(f"{ANDROID_NS}name")
            for element in root.findall("uses-permission")
        }
        self.assertIn("android.permission.WAKE_LOCK", permissions)
        self.assertIn("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", permissions)

        service = BACKEND_SERVICE_PATH.read_text(encoding="utf-8")
        activity = MAIN_ACTIVITY_PATH.read_text(encoding="utf-8")
        self.assertIn("PowerManager.PARTIAL_WAKE_LOCK", service)
        self.assertIn("void onDestroy()", service)
        self.assertIn("wakeLock.release()", service)
        self.assertIn("startForegroundService", activity)
        self.assertIn("ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", activity)


if __name__ == "__main__":
    unittest.main()
