# NAS 镜像部署（可选）

这套 `ops/` 文件在原有纯静态页面旁增加一个轻量 `nas-api` 服务，把项目 JSON 和截图原文件镜像到飞牛/NAS 目录；浏览器 IndexedDB 仍是本地工作库。

## 目录结构

```text
projects/<projectId>/project.json
projects/<projectId>/images/<imageId>.<ext>
groups/<groupId>.json
presets/default.json
```

## 启动

```bash
cd ops
cp .env.example .env   # 可按需修改路径和端口
docker compose up -d --build
```

默认端口：

- Web 主页面：`8092` → 容器 `8080`（同源反代 `/api/nas/`）
- 只读后端管理页：`127.0.0.1:8093` 和本机容器网桥 `172.18.0.1:8093` → `nas-api:8787`（仅本机/本机容器访问，不监听局域网和公网；可通过 SSH 隧道访问）

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PICTURE_OCR_DATA_DIR` | `./data` | 宿主机存储项目 JSON 和截图文件的目录 |
| `PICTURE_OCR_PORT` | `8092` | Web 页面宿主机端口 |
| `PICTURE_OCR_ADMIN_PORT` | `8093` | 只读管理页宿主机端口 |
| `PICTURE_OCR_ADMIN_BRIDGE_IP` | `172.18.0.1` | 额外绑定的本机 Docker 网桥地址（供内嵌浏览器等本机容器访问，不暴露到局域网） |
| `PICTURE_OCR_CODE_PERIOD` | `60` | 动态验证码自动轮换周期（秒，最小 10） |
| `NPM_REGISTRY` | `https://registry.npmjs.org/` | 构建阶段替换 lockfile 的 npm 源 |

## 登录方式（后台动态验证码）

后端已不再使用账号密码登录，改为定时自动轮换的动态验证码。验证码根据服务端密钥按时间窗口计算，默认每 60 秒更新一次；校验时接受当前周期及上一个周期，方便在切换边界输入。

- 登录管理页后，右上角会实时显示当前动态验证码和倒计时（每秒更新、到期自动刷新）
- 也可以在飞牛 NAS 后台运行以下命令获取当前验证码：

```bash
cd ops
sudo bash generate-code.sh
```

打开主应用「存储设置 → 飞牛 NAS 存储」或管理页 `/admin/login`，输入当前验证码完成校验后即可连接。

- 验证码不会以明文写入磁盘，由服务端密钥和当前时间窗口通过 HMAC 计算得出
- 校验成功签发 HMAC 签名的 `HttpOnly; SameSite=Strict` Cookie（有效期 7 天）
- 验证失败次数过多会临时限流
- 会话签名密钥保存在数据目录 `.auth.json`（权限 600）
- 旧的 `set-password.sh` 已不再用于登录

## 管理页与接口

- 管理页：`http://127.0.0.1:8093/admin/`（仅本机；只读查看项目、截图缩略图、下载原图；需要本机容器访问时可设置 `PICTURE_OCR_ADMIN_BRIDGE_IP`）
- 认证：`GET /api/nas/auth/status`、`POST /api/nas/auth/login`（提交 `{"code":"123456"}`）、`POST /api/nas/auth/logout`、`GET /api/nas/auth/current-code`（需登录，返回当前动态验证码和刷新时间）
- 健康检查：`GET /api/nas/health`（需登录）
- 库快照：`GET /api/nas/library`（需登录）
- 项目/图片：`GET|PUT|DELETE /api/nas/projects/<id>`、`GET|PUT|DELETE /api/nas/projects/<id>/images/<imageId>`（需登录；写项目会校验完整 schema，写图片会校验文件 magic 与声明 MIME 一致）
- 项目组/默认预设：`/api/nas/groups/<id>`、`/api/nas/presets/default`（需登录）

主应用在“存储设置 → 飞牛 NAS 存储”中登录后提供手动“立即同步到飞牛”和“从飞牛恢复缺失系统”；本地保存、增删项目/图片时也会自动防抖同步。不要把管理端口暴露到公网。

## 手机采集（飞牛 Web 端）

飞牛 Web 版现在也支持手机采集：先在主应用“存储设置 → 飞牛 NAS 存储”登录飞牛存储，然后项目列表或工作台中的“手机局域网采集 / 手机采集”按钮会启用。

- 电脑浏览器通过 `/api/control/*` 控制采集会话（需要登录 Cookie + `X-Evidence-Control: 1`）
- 手机通过带一次性会话令牌的链接访问同一 Web 应用（`/#/lan/<token>`），上传走 `/api/upload`、`/api/session`、`/api/upload-status`
- 生成的链接使用电脑当前打开的飞牛地址：同一局域网使用 NAS 内网地址，外网使用当前外网域名；手机需要能访问该地址
- 图片先由手机上传到 NAS 临时会话，再由电脑页面轮询确认并写入电脑浏览器 IndexedDB，随后自动同步到飞牛
- 会话默认 2 小时过期（`LAN_SESSION_TTL_SECONDS` 可调整）；停止会话或退出飞牛存储登录会立即使链接失效
- 控制接口按飞牛登录态保护；手机端只暴露随机令牌对应的采集/上传接口

### 独立手机 APK

Android APK 源码位于仓库 `mobile/` 目录，构建后的 APK 可由 Web 服务直接提供下载：`/picture-ocr-mobile.apk`（外网部署时可再通过反向代理暴露）。APK 首次启动时在右上角“设置”中填写飞牛 NAS 地址，加载 `/mobile-app.html`，使用与 Web 端相同的飞牛动态验证码登录；上传接口为 `POST /api/nas/mobile/projects/<projectId>/images?assetId=...&itemId=...`（需要登录 Cookie + `X-Evidence-Mobile: 1`），由 NAS 原子追加项目图片引用并保存原文件。电脑 Web 端同步时会从飞牛合并新增图片，不覆盖本地已有照片。
