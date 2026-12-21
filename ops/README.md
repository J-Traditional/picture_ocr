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
- 只读后端管理页：`8093` → `nas-api:8787`（内网访问，不经过公网映射）

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PICTURE_OCR_DATA_DIR` | `./data` | 宿主机存储项目 JSON 和截图文件的目录 |
| `PICTURE_OCR_PORT` | `8092` | Web 页面宿主机端口 |
| `PICTURE_OCR_ADMIN_PORT` | `8093` | 只读管理页宿主机端口 |
| `NPM_REGISTRY` | `https://registry.npmjs.org/` | 构建阶段替换 lockfile 的 npm 源 |

## 管理页与接口

- 管理页：`http://<NAS-IP>:8093/admin/`（只读查看项目、截图缩略图、下载原图；不提供修改/删除）
- 健康检查：`GET /api/nas/health`
- 库快照：`GET /api/nas/library`
- 项目/图片：`GET|PUT|DELETE /api/nas/projects/<id>`、`GET|PUT|DELETE /api/nas/projects/<id>/images/<imageId>`
- 项目组/默认预设：`/api/nas/groups/<id>`、`/api/nas/presets/default`

主应用在“存储设置 → 飞牛 NAS 存储”中提供手动“立即同步到飞牛”和“从飞牛恢复缺失系统”；本地保存、增删项目/图片时也会自动防抖同步。管理页不含登录鉴权，不要暴露到公网。
