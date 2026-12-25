package com.galact.pictureocr.mobile;

import android.app.Activity;
import android.Manifest;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    static final String PREFS = "picture_ocr_mobile";
    static final String KEY_SERVER = "server_url";
    static final String DEFAULT_SERVER = "";
    private static final int REQUEST_FILE_CHOOSER = 1001;
    private static final int REQUEST_NOTIFICATIONS = 1002;

    private WebView webView;
    private View nativeBar;
    private String currentServerHost = "";
    private ValueCallback<Uri[]> pendingFileCallback;
    private boolean pendingManualUpdateCheck = false;
    private Uri pendingCaptureUri;
    private File pendingCaptureFile;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        final boolean lan = this instanceof LanActivity;
        final String pairing = lan ? LanPairing.parse(getIntent().getDataString()) : null;
        if (lan && pairing == null) {
            Toast.makeText(this, "连接无效，请重新扫描电脑上的采集二维码", Toast.LENGTH_SHORT).show();
            finish();
            return;
        }
        final String authority = lan ? Uri.parse(pairing).getAuthority() : null;
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
        } else {
            window.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        }
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);

        final LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            int top;
            int bottom;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
                top = bars.top;
                bottom = bars.bottom;
            } else {
                top = insets.getSystemWindowInsetTop();
                bottom = insets.getSystemWindowInsetBottom();
            }
            v.setPadding(0, top, 0, bottom);
            return insets;
        });

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(12), dp(6), dp(8), dp(6));
        bar.setBackgroundColor(Color.WHITE);

        TextView title = new TextView(this);
        title.setText(lan ? "局域网采集" : "证据采集 · 手机端");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        title.setTextColor(Color.parseColor("#1c2230"));
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        bar.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button settings = new Button(this);
        settings.setText(lan ? "退出采集" : "设置");
        settings.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        settings.setAllCaps(false);
        settings.setOnClickListener(v -> { if (lan) confirmExit(); else showServerDialog(); });
        bar.addView(settings, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40)));
        nativeBar = bar;

        Button refresh = new Button(this);
        if (lan) refresh.setVisibility(View.GONE);
        refresh.setText("刷新");
        refresh.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        refresh.setAllCaps(false);
        refresh.setOnClickListener(v -> webView.reload());
        bar.addView(refresh, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40)));

        root.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#f1f3f7"));
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setSupportZoom(false);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(!lan);
        if (lan) {
            ws.setUserAgentString(ws.getUserAgentString() + " PictureOCR-LAN");
            ws.setCacheMode(WebSettings.LOAD_NO_CACHE);
        }
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, false);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!lan || ("http".equals(uri.getScheme()) && authority.equals(uri.getEncodedAuthority()))) return null;
                return new android.webkit.WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null, new java.io.ByteArrayInputStream(new byte[0]));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (lan) return !pairing.equals(uri.toString());
                String scheme = uri.getScheme();
                if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return true;
                String host = uri.getHost();
                if (host != null && !currentServerHost.isEmpty() && host.equalsIgnoreCase(currentServerHost)) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) { /* 没有可处理外部链接的应用 */ }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (pendingManualUpdateCheck) {
                    pendingManualUpdateCheck = false;
                    view.evaluateJavascript("window.__checkUpdate && window.__checkUpdate(true)", null);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    runOnUiThread(() -> { if (nativeBar != null) nativeBar.setVisibility(View.VISIBLE); });
                }
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                    pendingFileCallback = null;
                }
                pendingFileCallback = filePathCallback;
                cleanupPendingCapture();
                if (params != null && params.isCaptureEnabled()) {
                    return launchCamera();
                }
                return launchGallery();
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        if (lan) {
            setContentView(root);
            root.requestApplyInsets();
            new AlertDialog.Builder(this).setTitle("连接电脑采集")
                    .setMessage("电脑地址：" + authority + "\n请核对地址，仅在可信的 Wi-Fi 或热点中连接。照片将通过局域网明文发送到这台电脑。")
                    .setNegativeButton("取消", (dialog, which) -> finish())
                    .setOnCancelListener(dialog -> finish())
                    .setPositiveButton("连接", (dialog, which) -> webView.loadUrl(pairing)).show();
            return;
        }
        webView.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void ready() {
                runOnUiThread(() -> { if (nativeBar != null) nativeBar.setVisibility(View.GONE); });
            }

            @JavascriptInterface
            public void openSettings() {
                runOnUiThread(MainActivity.this::showServerDialog);
            }

            @JavascriptInterface
            public int getVersionCode() {
                return (int) UpdateChecker.installedVersionCode(MainActivity.this);
            }

            @JavascriptInterface
            public void showUpdate(String manifestJson, boolean manual) {
                runOnUiThread(() -> UpdateChecker.showUpdateFromJson(MainActivity.this, manifestJson, manual));
            }

            @JavascriptInterface
            public void toast(String message) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_SHORT).show());
            }
        }, "AndroidSettings");
        setContentView(root);
        root.requestApplyInsets();

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String server = normalizeServer(prefs.getString(KEY_SERVER, DEFAULT_SERVER));
        if (server.isEmpty()) showServerDialog();
        else loadServer(server);
        requestNotificationPermissionIfNeeded();
        UpdateChecker.schedulePeriodicJob(this);
        if (getIntent() != null && getIntent().getBooleanExtra("check_update", false)) {
            pendingManualUpdateCheck = true;
            getIntent().removeExtra("check_update");
        }
    }

    private void requestUpdateCheck(boolean manual) {
        if (webView == null) return;
        webView.evaluateJavascript("window.__checkUpdate && window.__checkUpdate(" + (manual ? "true" : "false") + ")", null);
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (prefs.getBoolean("notification_permission_asked", false)) return;
        prefs.edit().putBoolean("notification_permission_asked", true).apply();
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.getBooleanExtra("check_update", false)) {
            intent.removeExtra("check_update");
            requestUpdateCheck(true);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    static String normalizeServer(String value) {
        if (value == null) return "";
        String trimmed = value.trim();
        if (!trimmed.startsWith("https://") || Uri.parse(trimmed).getHost() == null) return "";
        while (trimmed.endsWith("/")) trimmed = trimmed.substring(0, trimmed.length() - 1);
        return trimmed;
    }

    private void loadServer(String server) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER, server).apply();
        Uri parsed = Uri.parse(server);
        currentServerHost = parsed.getHost() == null ? "" : parsed.getHost();
        if (nativeBar != null) nativeBar.setVisibility(View.VISIBLE);
        webView.loadUrl(server + "/mobile-app.html");
    }

    private void showServerDialog() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        final EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("例如 https://nas.example.com");
        input.setText(prefs.getString(KEY_SERVER, DEFAULT_SERVER));
        int pad = dp(20);
        LinearLayout box = new LinearLayout(this);
        box.setPadding(pad, dp(8), pad, 0);
        box.addView(input, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        new AlertDialog.Builder(this)
                .setTitle("自托管服务地址")
                .setMessage("直接连接电脑：用手机系统相机扫描电脑上的采集二维码，在浏览器中点“用 APP 采集”。无需填写服务器地址。")
                .setView(box)
                .setNeutralButton("检查更新", (dialog, which) -> requestUpdateCheck(true))
                .setNegativeButton("取消", null)
                .setPositiveButton("保存并连接", (dialog, which) -> {
                    String server = normalizeServer(input.getText().toString());
                    if (server.isEmpty()) {
                        Toast.makeText(this, "请输入有效的 HTTPS 地址", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    loadServer(server);
                })
                .show();
    }

    private boolean launchCamera() {
        try {
            File dir = PhotoProvider.captureDir(this);
            File file = new File(dir, "capture-" + System.currentTimeMillis() + ".jpg");
            pendingCaptureFile = file;
            pendingCaptureUri = Uri.parse("content://" + PhotoProvider.AUTHORITY + "/" + PhotoProvider.CAPTURE_DIR + "/" + file.getName());
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, pendingCaptureUri);
            intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(intent, REQUEST_FILE_CHOOSER);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            pendingCaptureUri = null;
            cleanupPendingCapture();
            Toast.makeText(this, "无法打开相机，请改用相册选择", Toast.LENGTH_SHORT).show();
            return finishFileChooser(null);
        }
    }

    private boolean launchGallery() {
        try {
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("image/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(Intent.createChooser(intent, "选择图片（可多选）"), REQUEST_FILE_CHOOSER);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            Toast.makeText(this, "无法打开图片选择器", Toast.LENGTH_SHORT).show();
            return finishFileChooser(null);
        }
    }

    private boolean finishFileChooser(Uri[] results) {
        ValueCallback<Uri[]> callback = pendingFileCallback;
        pendingFileCallback = null;
        if (callback != null) callback.onReceiveValue(results);
        if (pendingCaptureFile != null && (results == null || results.length == 0 || pendingCaptureFile.length() == 0)) {
            //noinspection ResultOfMethodCallIgnored
            pendingCaptureFile.delete();
        }
        pendingCaptureUri = null;
        pendingCaptureFile = null;
        return true;
    }

    private void cleanupPendingCapture() {
        if (pendingCaptureFile != null && pendingCaptureFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            pendingCaptureFile.delete();
        }
        pendingCaptureUri = null;
        pendingCaptureFile = null;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_FILE_CHOOSER) return;
        List<Uri> results = new ArrayList<>();
        if (pendingCaptureUri != null) {
            if (resultCode == RESULT_OK && pendingCaptureFile != null && pendingCaptureFile.exists() && pendingCaptureFile.length() > 0) {
                results.add(pendingCaptureUri);
            }
        } else if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                ClipData clip = data.getClipData();
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) results.add(uri);
                }
            } else if (data.getData() != null) {
                results.add(data.getData());
            }
        }
        finishFileChooser(results.isEmpty() ? null : results.toArray(new Uri[0]));
    }

    private void confirmExit() {
        new AlertDialog.Builder(this).setTitle("退出局域网采集？")
                .setMessage("未上传或尚未确认的照片不会保留在此页面。请先核对电脑上的照片。")
                .setNegativeButton("继续采集", null).setPositiveButton("退出", (dialog, which) -> finish()).show();
    }

    @Override
    public void onBackPressed() {
        if (this instanceof LanActivity) { confirmExit(); return; }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
        if (this instanceof LanActivity) return;
        UpdateChecker.tryPendingInstall(this);
        requestUpdateCheck(false);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_NOTIFICATIONS && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            requestUpdateCheck(false);
        }
    }

    @Override
    protected void onDestroy() {
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        cleanupPendingCapture();
        if (webView != null) {
            webView.setWebChromeClient(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
