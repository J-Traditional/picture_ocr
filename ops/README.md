# Web 版自托管镜像（可选）

浏览器仍将系统、项目组和截图保存在本机。需要把它们同时保存在自己的服务器上时，可按下方方式部署 Web 版，并在「存储设置」里启用自托管镜像。未启用时不请求镜像服务。桌面版不使用这项服务。

## 使用 Docker Compose 部署

可使用普通 Linux 服务器、自己的电脑或支持 Docker Compose 的 NAS（如飞牛、群晖），不依赖厂商服务。以下命令从仓库根目录执行，配置文件位于 `ops/`。首次部署时把 `.env.example` 复制为 `.env`，已有配置请直接编辑，不要覆盖。

| 配置项 | 用途 |
| --- | --- |
| `NAS_WRITE_PASSWORD` | `writer` 的读写密码，供 Web 版同步与恢复使用 |
| `NAS_READ_PASSWORD` | `reader` 的只读密码，供管理页查看、下载原图使用 |
| `PICTURE_OCR_DATA_DIR` | 宿主机镜像目录，默认 `./data`。请使用持久存储，如飞牛上的专用数据目录 |
| `PICTURE_OCR_PORT` | 宿主机回环端口，默认 `8092` |
| `NPM_REGISTRY` | 构建前端时使用的 npm 源 |

请使用两个不同的随机长密码，分别限制知悉人员。密码缺失、为空白或相同时无法访问服务。只有 API 容器需要密码，不要把密码写入前端源码、构建参数、URL 或日志。限制 `.env`、容器配置及镜像目录的读取权限；不要共享包含展开后密码的 Compose 配置。

```bash
cd ops
docker compose up -d --build
```

在部署主机上访问 `http://127.0.0.1:8092/`。其他设备请使用部署主机上的 **HTTPS 反向代理**，将一个独立域名的根路径转发至 `http://127.0.0.1:8092`，保留 `Authorization`、`WWW-Authenticate`、`If-Match`、`If-None-Match`、查询参数和响应状态，允许 PUT 和至少 35 MiB 的请求。不要缓存 `/admin/` 或 `/api/nas/` 的响应，不要记录授权头。HTTP Basic 本身不加密，请勿把明文 HTTP 暴露到局域网或公网。容器内的 `8787` 不映射到宿主机，管理页和 API 与 Web 应用共用一个入口。

浏览器按来源隔离数据。更换协议、域名或端口后，原地址的本机库不会自动随之迁移。切换地址前请先在原地址导出数据包，并保留原库。

## 手机直传（可选）

先在 Web 版全量同步要采集的系统。部署可信 HTTPS 入口，在 `ops/.env` 设置 `NAS_MOBILE=1` 并运行 `docker compose -f ops/docker-compose.yml up -d nas-api`。默认关闭，不影响原有局域网扫码。

管理员在仓库根目录运行 `bash ops/generate-code.sh`，将当期六位码交给采集人员。验证码每分钟更新，登录后可访问多个项目，只向获授权人员提供。只读管理页不提供验证码。

手机浏览器打开同站 `/mobile-app.html`，或在 Android 客户端填写站点地址。选好系统、分类、资产和检查项后拍照或选图。上传成功即已保存到服务器，电脑可关机。拍摄时需要联网，失败时请保留原图。

电脑重新上线后，回到首页执行「全量同步」接收照片；本机缺少整个系统时先「恢复缺失系统」。若检查项已删除或版本冲突，服务器保留待同步记录，请核对两端数据后再处理。

## 同步、查看与恢复

1. 在 Web 版「存储设置 → 自托管镜像」输入读写密码并启用。授权只在当前页面有效，刷新后需重新启用。第一次使用或断网恢复后，执行「全量同步」。后续本机变更自动同步，网络故障不影响本机保存。关闭后停止后续同步。
2. 在同一站点访问 `/admin/`，在浏览器弹窗中输入用户名 `reader` 和只读密码。只读用户可查看系统、下载原始证据，但不能写入。浏览器可能缓存 Basic 登录信息；在共用设备上请用独立的隐私窗口，使用后关闭全部隐私窗口。
3. 恢复只补入本机缺失的系统，不覆盖已有系统或本机默认预设。出现版本冲突，请先保存本机数据包并在管理页核对远端内容。镜像不自动合并不同设备的修改。

本机删除不会联动删除远端文件。镜像目录保存明文 JSON 和原图，旧图、未完成上传的图片也会占用空间，可能包含敏感信息。管理页仅统计已发布清单，不能代替磁盘用量。每个系统只保存当前已发布的文档，不提供文档版本历史。请另设独立备份，按保留要求管理服务器数据。

## 本机调试（Python 3.11+）

在仓库根目录的 Bash 终端运行，按提示分别输入两个密码。服务只用 Python 标准库，默认监听 `127.0.0.1:8787`，数据写到 `ops/data/`。也可预先用 `NAS_DATA_DIR` 指定独立测试目录。

```bash
read -rsp 'writer 密码: ' NAS_WRITE_PASSWORD; echo
read -rsp 'reader 密码: ' NAS_READ_PASSWORD; echo
NAS_WRITE_PASSWORD="$NAS_WRITE_PASSWORD" NAS_READ_PASSWORD="$NAS_READ_PASSWORD" python ops/nas_server.py
```

访问 `http://127.0.0.1:8787/admin/`，或在另一终端运行 `curl -u reader http://127.0.0.1:8787/api/nas/health`，按提示输入只读密码。Python 仅提供管理页和 API，主应用需要上方同源反向代理。独立回归：`python -B ops/test_nas_server.py -v`，使用临时目录和随机回环端口，不读取正式镜像。

## 存储与协议

一个数据目录只允许一个 `nas-api` 进程写入，文件系统须支持同目录原子替换。旧版无版本记录的 JSON 不会被覆盖。升级前应保留原目录和本机数据包，改用新的空目录，再从确认完整的本机库全量同步；若只剩旧镜像副本，请先保留原件，不要用空库替换。

```text
projects/<系统ID>/project.json                  当前系统文档、图片清单和版本
projects/<系统ID>/images/<图片ID>/<sha256>.<扩展名>
groups/<项目组ID>.json                         项目组和版本
presets/default.json                           默认预设和版本
```

接口前缀为 `/api/nas`，全部要求 HTTP Basic，不支持 DELETE。凭据无效返回 `401`，只读账号写入返回 `403`。

- `GET /health` 返回 `protocol: 2` 和已发布的系统、图片数量。`GET /library` 返回 `projects`（每项含 `document`、`images`、`revision`）、`groups`、`groupRevisions`、`defaultPreset` 和 `defaultPresetRevision`。
- `PUT /projects/<id>/images/<imageId>?sha256=<小写十六进制摘要>` 以原始图片 MIME 上传二进制，默认上限 30 MiB。`GET` 同一地址下载并校验该版本原图。支持 PNG、JPEG、WebP、GIF、BMP。
- 上传所有原图后，`PUT /projects/<id>` 提交 `{document, images}`，清单每项为 `{imageId, mimeType, size, sha256}`。服务核对图片引用、类型、长度和摘要后才发布。`PUT /groups/<id>` 和 `PUT /presets/default` 分别提交项目组与预设原对象。JSON 默认上限 4 MiB。
- 三类 JSON 新建时发送 `If-None-Match: *`，更新时发送 `If-Match: "上次确认的版本"`。成功响应中的 `revision` 是不带额外引号的版本字符串。相同内容可重试；条件不符或原记录无法确认时返回 `412` 或 `409`，不得取得新版本号后强制重试覆盖。

## 验证同步和恢复

修改协议后，在仓库根目录运行 `python -B ops/test_nas_server.py`，再运行 `npm run build` 和 `node scripts/verify-self-hosted.mjs`。后者用两个独立浏览器环境验证：默认关闭时无请求，正常同步后能从空库恢复；旧端写入不能覆盖新版本，损坏的图片不能写入本机。项目组比较忽略 JSON 对象字段顺序，但同一标识下的内容不同必须阻止恢复。
