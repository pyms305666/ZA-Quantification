package com.zaquant.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 前台保活服务 + 网络切换即时重连监听。
 *
 * - 锁屏期间保持常驻通知 + PARTIAL_WAKE_LOCK 防止系统冻结 Python 后端；
 * - 监听 ConnectivityManager 网络变化（Wi-Fi ↔ 5G / 断网恢复），第一时间通知
 *   mobile_api.force_reconnect() 立即重连，避免等待心跳超时。
 */
public class BackendService extends Service {
    private static final String CHANNEL_ID = "zaquant_backend";
    private static final int NOTIFICATION_ID = 1;
    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private final AtomicBoolean sawInitialNetwork = new AtomicBoolean(false);

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        Notification notification = builder
                .setContentTitle("ZA量化")
                .setContentText("行情连接保持中")
                .setSmallIcon(R.drawable.ic_notification)
                .setPriority(Notification.PRIORITY_LOW)
                .setOngoing(true)
                .build();
        startForeground(NOTIFICATION_ID, notification);
        acquireWakeLock();

        try {
            if (!Python.isStarted()) {
                Python.start(new AndroidPlatform(this));
            }
            System.setProperty("za.filesdir", getFilesDir().getAbsolutePath());
            Python.getInstance().getModule("backend_main").callAttr("start");
        } catch (RuntimeException error) {
            releaseWakeLock();
            stopSelf();
            throw error;
        }
        registerNetworkReconnectCallback();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    private void registerNetworkReconnectCallback() {
        try {
            connectivityManager = getSystemService(ConnectivityManager.class);
            if (connectivityManager == null) {
                return;
            }
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    // 跳过首次注册回调，仅在后续网络切换/断网恢复时主动触发即时重连
                    if (!sawInitialNetwork.compareAndSet(false, true)) {
                        new Thread(() -> {
                            try {
                                if (Python.isStarted()) {
                                    Python.getInstance()
                                            .getModule("mobile_api")
                                            .callAttr("force_reconnect", "网络切换");
                                }
                            } catch (Exception ignored) {}
                        }).start();
                    }
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
        }
    }

    private void unregisterNetworkReconnectCallback() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {}
        }
        networkCallback = null;
    }

    private void acquireWakeLock() {
        PowerManager powerManager = getSystemService(PowerManager.class);
        if (powerManager == null || (wakeLock != null && wakeLock.isHeld())) {
            return;
        }
        wakeLock = powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK, getPackageName() + ":backend");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        wakeLock = null;
    }

    @Override
    public void onDestroy() {
        unregisterNetworkReconnectCallback();
        releaseWakeLock();
        super.onDestroy();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "ZA量化后台", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("保持行情连接，锁屏时不被系统冻结");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
    }
}
