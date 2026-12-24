# 证据采集手机端 APK

独立 Android WebView 应用，用于手机拍照/选图后直接上传到飞牛 NAS 上证据采集平台的对应项目检查项。

- APK：`picture-ocr-mobile.apk`（v1.5.0，versionCode 7）
- 首次启动点击右上角 **设置** 填写飞牛 NAS 地址（例如 `https://nas.example.com:8787` 或 `http://192.168.1.10:8092`）
- 最低 Android 7.0（API 24），目标 API 35
- 动态验证码在飞牛管理后台右上角查看，或运行 `sudo bash ops/generate-code.sh`
- 登录 Cookie 保存在 WebView 中，有效期 7 天；退出或过期后重新输入动态验证码
- 采集界面由飞牛上的 `/mobile-app.html` 提供；NAS 后端负责写入项目和保存原始图片
- 构建后可发布到 Web 静态目录 `public/picture-ocr-mobile.apk`

构建：`./build.sh`（需要 Android SDK 35，可通过 `ANDROID_SDK_ROOT` 指定；签名密钥 `picture-ocr-mobile.keystore` 与 `signing.properties` 请保留，用于后续升级签名一致，不应提交到版本库）。

## 自动更新

- Web 静态目录提供 `picture-ocr-mobile-version.json`（由 `build.sh` 自动生成），包含 versionCode、versionName、APK 地址、大小和 SHA-256。
- APK 启动/返回前台时检查版本清单，前台每 15 分钟及后台 JobScheduler 也会检查；发现新版本会显示更新提示并发送通知。
- 点击升级后在应用内下载并校验 SHA-256，再调用系统安装器升级；Android 8+ 首次需要允许“安装未知应用”。
