# 证据采集手机端 APK

Android WebView 客户端支持连接电脑采集，也可以将照片上传到自托管服务已有系统的检查项。

## 局域网连接电脑

电脑开启局域网采集，手机与电脑连接同一可信 Wi-Fi 或热点。用系统相机扫描电脑二维码，在 Android Chrome 打开的采集页点「用 APP 采集」，核对电脑地址后点「连接」。扫码应用不支持唤起 APP 时，请用 Chrome 打开链接，或直接在浏览器中采集。

无需设置服务器地址。在检查项右侧点「拍照」或「相册」，相册可以一次选择多张。上传前点缩略图可放大核对。此模式使用局域网明文 HTTP，电脑需保持在线。结束前请核对电脑已收到照片，未完成的上传不会在退出后自动续传。

## 自托管服务器

请先按[部署说明](../ops/README.md)启用手机直传。

- APK：`picture-ocr-mobile.apk`（v1.5.0，versionCode 7）
- 首次启动点击右上角 **设置** 填写服务地址（例如 `https://nas.example.com`）
- 最低 Android 7.0（API 24），目标 API 35
- 向管理员获取动态验证码，退出、会话过期或服务重启后需重新登录。
- 也可以用浏览器打开 `/mobile-app.html`。上传成功后，电脑端通过「全量同步」接收照片。

## 构建与部署

构建：`bash build.sh`（需要 Android SDK 35，可通过 `ANDROID_SDK_ROOT` 指定；签名密钥 `picture-ocr-mobile.keystore` 与 `signing.properties` 请保留，用于后续升级签名一致，不应提交到版本库）。

正式构建建议设置 `PICTURE_OCR_SIGNING_FILE` 指向仓库外的 `signing.properties`，其中 `KEYSTORE` 使用密钥库的绝对路径，`ALIAS` 和 `STOREPASS` 分别指定别名和密码。指定的配置或密钥不存在时构建会中止。未指定配置且本地没有签名文件时，脚本会尝试创建新密钥。已分发过 APK 的站点必须沿用原签名，并在 `AndroidManifest.xml` 和 `build.sh` 中同步提高版本号和 `versionCode`，否则不能正常覆盖升级。

默认情况下，脚本把 APK、ZIP 和版本清单写入仓库的 `public/`。先构建 APK，再重新构建并部署 Web 镜像。仅部署仓库源码不会自动生成 APK。部署后核对站点根目录下的清单与实际 APK 的大小和 SHA-256 一致。

## 自动更新

更新检查使用已配置的 HTTPS 自托管地址，不使用扫码取得的临时电脑地址。

- Web 静态目录提供 `picture-ocr-mobile-version.json`（由 `build.sh` 自动生成），包含 versionCode、versionName、APK 地址、大小和 SHA-256。
- APK 启动/返回前台时检查版本清单，前台每 15 分钟及后台 JobScheduler 也会检查；发现新版本会显示更新提示并发送通知。
- 点击升级后在应用内下载并校验 SHA-256，再调用系统安装器升级；Android 8+ 首次需要允许“安装未知应用”。
