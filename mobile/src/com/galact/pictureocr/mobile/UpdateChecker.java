package com.galact.pictureocr.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.ProgressDialog;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;

/** 检查飞牛上的 APK 版本清单，提示并在应用内下载安装新版本。 */
public final class UpdateChecker {
    private static final String VERSION_FILE = "/picture-ocr-mobile-version.json";
    private static final String KEY_LAST_NOTIFIED = "last_notified_version_code";
    private static final String KEY_PENDING_APK = "pending_install_apk";
    private static final String CHANNEL_ID = "picture_ocr_update";
    private static final int NOTIFICATION_ID = 2001;
    private static final int JOB_ID = 2002;
    private static final long CHECK_INTERVAL_MS = 15 * 60 * 1000L;
    private static final long MAX_APK_BYTES = 100L * 1024 * 1024;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static volatile long lastCheckAt = 0L;
    private static volatile boolean checking = false;
    private static File pendingInstallFile;
    private static ProgressDialog progressDialog;

    private UpdateChecker() {}

    public static String getServer(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        String server = MainActivity.normalizeServer(prefs.getString(MainActivity.KEY_SERVER, MainActivity.DEFAULT_SERVER));
        return server.isEmpty() ? MainActivity.DEFAULT_SERVER : server;
    }

    public static long installedVersionCode(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= 28) return info.getLongVersionCode();
            return info.versionCode;
        } catch (PackageManager.NameNotFoundException e) {
            return 0L;
        }
    }

    private static JSONObject fetchManifest(Context context, String server) throws Exception {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(server + VERSION_FILE + "?ts=" + System.currentTimeMillis());
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(8000);
            connection.setRequestMethod("GET");
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Cache-Control", "no-cache");
            connection.setUseCaches(false);
            try {
                connection.setRequestProperty("User-Agent", android.webkit.WebSettings.getDefaultUserAgent(context));
                connection.setRequestProperty("Referer", server + "/mobile-app.html");
                connection.setRequestProperty("Origin", server);
                String cookie = android.webkit.CookieManager.getInstance().getCookie(server);
                if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
            } catch (Exception ignored) { /* ignore optional browser headers */ }
            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) return null;
            try (InputStream input = new BufferedInputStream(connection.getInputStream())) {
                StringBuilder text = new StringBuilder();
                byte[] buffer = new byte[4096];
                int count;
                while ((count = input.read(buffer)) > 0) {
                    text.append(new String(buffer, 0, count, java.nio.charset.StandardCharsets.UTF_8));
                    if (text.length() > 64 * 1024) throw new IllegalStateException("版本清单过大");
                }
                return new JSONObject(text.toString());
            }
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static boolean isNewer(JSONObject manifest, long currentCode) {
        return manifest != null && manifest.optLong("versionCode", 0) > currentCode;
    }

    public static void checkForUpdate(Activity activity, boolean manual) {
        if (activity == null || activity.isFinishing()) return;
        long now = System.currentTimeMillis();
        if (!manual && checking) return;
        if (!manual && now - lastCheckAt < 30 * 1000L) return;
        checking = true;
        lastCheckAt = now;
        final Context appContext = activity.getApplicationContext();
        final String server = getServer(appContext);
        new Thread(() -> {
            JSONObject manifest = null;
            try {
                manifest = fetchManifest(appContext, server);
            } catch (Exception ignored) { /* 网络失败时保持静默 */ }
            checking = false;
            final JSONObject result = manifest;
            MAIN.post(() -> {
                if (activity.isFinishing()) return;
                long current = installedVersionCode(appContext);
                if (isNewer(result, current)) {
                    if (manual || shouldPrompt(appContext, result.optLong("versionCode", 0))) {
                        markNotified(appContext, result.optLong("versionCode", 0));
                        showUpdateDialog(activity, result);
                    }
                } else if (manual) {
                    Toast.makeText(activity, result == null ? "暂时无法检查更新，请稍后再试" : "当前已是最新版本", Toast.LENGTH_SHORT).show();
                }
            });
        }, "picture-ocr-update-check").start();
    }

    /** 由 WebView 页面（同源 fetch）检查更新后回调，避免 Java 网络栈与浏览器/WAF 行为不一致。 */
    public static void showUpdateFromJson(Activity activity, String manifestJson, boolean manual) {
        if (activity == null || activity.isFinishing()) return;
        try {
            JSONObject manifest = new JSONObject(manifestJson);
            long current = installedVersionCode(activity);
            if (!isNewer(manifest, current)) {
                if (manual) Toast.makeText(activity, "当前已是最新版本", Toast.LENGTH_SHORT).show();
                return;
            }
            long remoteCode = manifest.optLong("versionCode", 0);
            if (manual || shouldPrompt(activity, remoteCode)) {
                markNotified(activity, remoteCode);
                showUpdateDialog(activity, manifest);
            }
        } catch (Exception e) {
            if (manual) Toast.makeText(activity, "版本信息无效", Toast.LENGTH_SHORT).show();
        }
    }

    private static boolean shouldPrompt(Context context, long versionCode) {
        SharedPreferences prefs = context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        return prefs.getLong(KEY_LAST_NOTIFIED, 0L) != versionCode;
    }

    private static void markNotified(Context context, long versionCode) {
        context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE).edit().putLong(KEY_LAST_NOTIFIED, versionCode).apply();
    }

    private static void showUpdateDialog(Activity activity, JSONObject manifest) {
        String versionName = manifest.optString("versionName", String.valueOf(manifest.optLong("versionCode", 0)));
        String notes = manifest.optString("notes", "");
        String message = "发现新版本 v" + versionName;
        if (!notes.trim().isEmpty()) message += "\n\n" + notes;
        new AlertDialog.Builder(activity)
                .setTitle("发现新版本")
                .setMessage(message)
                .setNegativeButton("稍后", null)
                .setPositiveButton("立即升级", (dialog, which) -> startDownload(activity, manifest))
                .show();
    }

    private static String resolveApkUrl(String server, String apkUrl) throws Exception {
        URL base = new URL(server + "/");
        URL resolved = new URL(base, apkUrl.startsWith("/") ? apkUrl.substring(1) : apkUrl);
        return resolved.toString();
    }

    private static void startDownload(Activity activity, JSONObject manifest) {
        final String server = getServer(activity);
        final String apkUrl;
        try {
            apkUrl = resolveApkUrl(server, manifest.optString("apkUrl", "picture-ocr-mobile.apk"));
        } catch (Exception e) {
            Toast.makeText(activity, "更新地址无效", Toast.LENGTH_SHORT).show();
            return;
        }
        final long expectedSize = manifest.optLong("size", 0L);
        final String expectedSha = manifest.optString("sha256", "").toLowerCase(Locale.ROOT);
        final int versionCode = manifest.optInt("versionCode", 0);
        if (progressDialog != null && progressDialog.isShowing()) progressDialog.dismiss();
        progressDialog = new ProgressDialog(activity);
        progressDialog.setTitle("正在下载更新");
        progressDialog.setMessage("准备下载…");
        progressDialog.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        progressDialog.setIndeterminate(false);
        progressDialog.setMax(100);
        progressDialog.setCancelable(false);
        progressDialog.show();
        final File target = new File(PhotoProvider.updateDir(activity), "update-" + versionCode + ".apk");
        final File temp = new File(PhotoProvider.updateDir(activity), "update-" + versionCode + ".apk.part");
        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                if (temp.exists() && !temp.delete()) throw new IllegalStateException("无法清理旧更新文件");
                URL url = new URL(apkUrl);
                connection = (HttpURLConnection) url.openConnection();
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(60000);
                connection.setRequestProperty("Cache-Control", "no-cache");
                connection.setUseCaches(false);
                int code = connection.getResponseCode();
                if (code < 200 || code >= 300) throw new IllegalStateException("下载失败（HTTP " + code + "）");
                long total = connection.getContentLengthLong();
                if (total <= 0) total = expectedSize;
                if (total > MAX_APK_BYTES) throw new IllegalStateException("更新包过大");
                MessageDigest digest = expectedSha.matches("[0-9a-f]{64}") ? MessageDigest.getInstance("SHA-256") : null;
                long downloaded = 0L;
                long lastPercent = -1L;
                try (InputStream input = new BufferedInputStream(connection.getInputStream());
                     FileOutputStream output = new FileOutputStream(temp)) {
                    byte[] buffer = new byte[16384];
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        output.write(buffer, 0, read);
                        if (digest != null) digest.update(buffer, 0, read);
                        downloaded += read;
                        if (downloaded > MAX_APK_BYTES) throw new IllegalStateException("更新包过大");
                        if (total > 0) {
                            long percent = Math.min(100, downloaded * 100 / total);
                            if (percent != lastPercent) {
                                lastPercent = percent;
                                final int shown = (int) percent;
                                MAIN.post(() -> { if (progressDialog != null && progressDialog.isShowing()) progressDialog.setProgress(shown); });
                            }
                        }
                    }
                }
                if (expectedSize > 0 && downloaded != expectedSize) throw new IllegalStateException("更新包大小不匹配");
                if (digest != null) {
                    StringBuilder hex = new StringBuilder();
                    for (byte b : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", b));
                    if (!hex.toString().equals(expectedSha)) throw new IllegalStateException("更新包摘要校验失败");
                }
                if (target.exists() && !target.delete()) throw new IllegalStateException("无法替换旧更新包");
                if (!temp.renameTo(target)) throw new IllegalStateException("无法保存更新包");
                MAIN.post(() -> {
                    dismissProgress();
                    launchInstaller(activity, target);
                });
            } catch (Exception error) {
                if (connection != null) connection.disconnect();
                if (temp.exists()) temp.delete();
                final String message = error instanceof Exception && error.getMessage() != null ? error.getMessage() : "下载更新失败";
                MAIN.post(() -> {
                    dismissProgress();
                    if (!activity.isFinishing()) {
                        new AlertDialog.Builder(activity)
                                .setTitle("更新失败")
                                .setMessage(message)
                                .setPositiveButton("确定", null)
                                .show();
                    }
                });
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "picture-ocr-update-download").start();
    }

    private static void dismissProgress() {
        if (progressDialog != null) {
            try { progressDialog.dismiss(); } catch (Exception ignored) { /* ignore */ }
            progressDialog = null;
        }
    }

    private static void launchInstaller(Activity activity, File apk) {
        if (activity == null || activity.isFinishing()) return;
        if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
            pendingInstallFile = apk;
            new AlertDialog.Builder(activity)
                    .setTitle("需要安装权限")
                    .setMessage("请在系统设置中允许“证据采集”安装未知应用，然后返回应用继续升级。")
                    .setNegativeButton("稍后", (dialog, which) -> pendingInstallFile = null)
                    .setPositiveButton("去设置", (dialog, which) -> {
                        try {
                            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName()));
                            activity.startActivity(settings);
                        } catch (Exception e) {
                            Toast.makeText(activity, "无法打开安装权限设置", Toast.LENGTH_SHORT).show();
                        }
                    })
                    .show();
            return;
        }
        startInstallIntent(activity, apk);
    }

    private static void startInstallIntent(Activity activity, File apk) {
        try {
            Uri uri = Uri.parse("content://" + PhotoProvider.AUTHORITY + "/updates/" + apk.getName());
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.setClipData(ClipData.newRawUri("apk", uri));
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(activity, "无法打开安装器：" + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    /** 从系统设置页返回后，如果权限已授予就继续安装。 */
    public static void tryPendingInstall(Activity activity) {
        if (pendingInstallFile == null || activity == null) return;
        File apk = pendingInstallFile;
        if (!apk.exists()) { pendingInstallFile = null; return; }
        if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
            // 用户还没授予权限，保留待安装文件，下次点“立即升级”可继续；避免反复弹设置。
            return;
        }
        pendingInstallFile = null;
        startInstallIntent(activity, apk);
    }

    public static void clearPendingInstall() {
        pendingInstallFile = null;
    }

    public static void schedulePeriodicJob(Context context) {
        try {
            JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (scheduler == null || scheduler.getPendingJob(JOB_ID) != null) return;
            ComponentName component = new ComponentName(context, UpdateJobService.class);
            JobInfo job = new JobInfo.Builder(JOB_ID, component)
                    .setPeriodic(CHECK_INTERVAL_MS)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .build();
            scheduler.schedule(job);
        } catch (Exception ignored) { /* 某些 ROM 禁用 JobScheduler 时不影响主流程 */ }
    }

    public static void checkInBackground(Context context) {
        long current = installedVersionCode(context);
        JSONObject manifest;
        try {
            manifest = fetchManifest(context, getServer(context));
        } catch (Exception e) {
            return;
        }
        if (!isNewer(manifest, current)) return;
        long remoteCode = manifest.optLong("versionCode", 0);
        if (!shouldPrompt(context, remoteCode)) return;
        markNotified(context, remoteCode);
        postUpdateNotification(context, manifest);
    }

    private static void postUpdateNotification(Context context, JSONObject manifest) {
        try {
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "应用更新", NotificationManager.IMPORTANCE_DEFAULT);
                channel.setDescription("证据采集手机端新版本通知");
                manager.createNotificationChannel(channel);
            }
            Intent open = new Intent(context, MainActivity.class);
            open.putExtra("check_update", true);
            open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pending = PendingIntent.getActivity(context, 0, open, flags);
            String versionName = manifest.optString("versionName", "");
            Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(context, CHANNEL_ID)
                    : new Notification.Builder(context);
            builder.setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("证据采集有新版本" + (versionName.isEmpty() ? "" : " v" + versionName))
                    .setContentText("点击打开应用并升级")
                    .setAutoCancel(true)
                    .setContentIntent(pending);
            manager.notify(NOTIFICATION_ID, builder.build());
        } catch (Exception ignored) { /* 通知权限未授权时保持静默，应用内仍会提示 */ }
    }
}
