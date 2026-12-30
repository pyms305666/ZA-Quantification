package com.zaquant.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * App 主界面：全屏深色 WebView 加载本机 Python 行情与评估后端。
 */
public class MainActivity extends Activity {
    private WebView web;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        if (window != null) {
            window.setStatusBarColor(Color.parseColor("#1B1A31"));
            window.setNavigationBarColor(Color.parseColor("#1B1A31"));
        }

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#100F20"));
        boolean isDebuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(isDebuggable);
        if (isEmulator()) {
            web.setLayerType(android.view.View.LAYER_TYPE_SOFTWARE, null);
        }

        WebSettings st = web.getSettings();
        st.setJavaScriptEnabled(true);
        st.setCacheMode(WebSettings.LOAD_NO_CACHE);
        st.setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // minSdk 24 支持带 Uri 的回调。内嵌页面只交给本应用的本地服务，
                // 其余网页通过系统浏览器打开，避免在行情页面内切换到外部站点。
                Uri uri = request.getUrl();
                if ("http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost())
                        && uri.getPort() == 8000) {
                    return false;
                }
                if (request.isForMainFrame() && ("http".equals(uri.getScheme())
                        || "https".equals(uri.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (ActivityNotFoundException ignored) {}
                }
                return true;
            }
        });
        setContentView(web);
        web.loadDataWithBaseURL(null,
            "<html><body style='margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#100f20;font-family:sans-serif;'>"
            + "<div style='background:#c9b4fa;color:#1b1a31;font:italic 700 34px sans-serif;border-radius:14px;padding:8px 16px;margin-bottom:12px;'>Z</div>"
            + "<div style='font-size:22px;font-weight:800;color:#f3efff;letter-spacing:1px;margin-bottom:8px;'>ZA量化</div>"
            + "<div style='font-size:13px;color:#b4b1cd;'>正在启动本地行情引擎…</div></body></html>",
            "text/html", "utf-8", null);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
            }
        }
        Intent backendService = new Intent(this, BackendService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(backendService);
        } else {
            startService(backendService);
        }
        requestBatteryOptimizationExemptionOnce();
        waitAndLoad();
    }

    private void requestBatteryOptimizationExemptionOnce() {
        PowerManager powerManager = getSystemService(PowerManager.class);
        if (powerManager == null
                || powerManager.isIgnoringBatteryOptimizations(getPackageName())) {
            return;
        }
        SharedPreferences preferences = getSharedPreferences("backend", MODE_PRIVATE);
        if (preferences.getBoolean("battery_optimization_requested", false)) {
            return;
        }
        preferences.edit().putBoolean("battery_optimization_requested", true).apply();
        try {
            Intent request = new Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName()));
            startActivity(request);
        } catch (ActivityNotFoundException ignored) {
        }
    }

    private boolean isGatewayReady() throws java.io.IOException, org.json.JSONException {
        // 与桌面入口采用相同判断。端口可能已有其他服务响应，不能只凭 HTTP 200 加载页面。
        HttpURLConnection c = (HttpURLConnection) new URL(
                "http://127.0.0.1:8000/api/v1/status").openConnection();
        c.setConnectTimeout(1500);
        c.setReadTimeout(2500);
        c.setInstanceFollowRedirects(false);
        try {
            if (c.getResponseCode() != 200) {
                return false;
            }
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(c.getInputStream(), "UTF-8"))) {
                // Starlette 状态接口固定返回单行 JSON，未登录时 connected 仍是布尔值。
                JSONObject status = new JSONObject(reader.readLine());
                return "C 直连版".equals(status.optString("route"))
                        && status.opt("connected") instanceof Boolean;
            }
        } finally {
            c.disconnect();
        }
    }

    private void waitAndLoad() {
        new Thread(() -> {
            for (int i = 0; i < 90; i++) {
                try {
                    Thread.sleep(600);
                    if (isGatewayReady()) {
                        runOnUiThread(() -> web.loadUrl("http://127.0.0.1:8000/"));
                        return;
                    }
                } catch (Exception ignored) {}
                try {
                    if (com.chaquo.python.Python.isStarted()) {
                        String err = com.chaquo.python.Python.getInstance()
                            .getModule("backend_main").callAttr("last_error").toString();
                        if (err != null && !err.isEmpty()) {
                            final String safeErr = err.replace("<", "&lt;").replace(">", "&gt;");
                            runOnUiThread(() -> web.loadDataWithBaseURL(null,
                                "<html><body style='margin:0;padding:32px;background:#100f20;font-family:sans-serif;color:#ef5350;'>"
                                + "<h3>本地行情引擎启动失败</h3><pre style='white-space:pre-wrap;color:#f3efff;font-size:12px;'>"
                                + safeErr + "</pre></body></html>",
                                "text/html", "utf-8", null));
                            return;
                        }
                    }
                } catch (Exception ignored) {}
            }
            runOnUiThread(() -> web.loadDataWithBaseURL(null,
                "<html><body style='margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#100f20;font-family:sans-serif;color:#e0a93c;'>"
                + "后端启动超时，请关闭应用重试</body></html>",
                "text/html", "utf-8", null));
        }).start();
    }

    private static boolean isEmulator() {
        return Build.FINGERPRINT.startsWith("generic")
                || Build.FINGERPRINT.startsWith("unknown")
                || Build.MODEL.contains("google_sdk")
                || Build.MODEL.contains("Emulator")
                || Build.MODEL.contains("Android SDK built for x86")
                || Build.MANUFACTURER.contains("Genymotion")
                || (Build.BRAND.startsWith("generic") && Build.DEVICE.startsWith("generic"))
                || "google_sdk".equals(Build.PRODUCT);
    }

    @Override
    public void onBackPressed() {
        if (web != null) {
            web.evaluateJavascript("window.navigateBack ? window.navigateBack() : false", value -> {
                if ("true".equals(value)) {
                    return;
                }
                super.onBackPressed();
            });
            return;
        }
        super.onBackPressed();
    }
}
