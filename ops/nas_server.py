#!/usr/bin/env python3
"""Web NAS 镜像：先写不可变原图，再按版本原子发布引用清单。每个数据目录只运行一个服务进程。"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import tempfile
import time
from datetime import datetime, timezone
from http.cookies import SimpleCookie, CookieError
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

DATA_DIR = Path(os.environ.get("NAS_DATA_DIR", Path(__file__).with_name("data")))
HOST = os.environ.get("NAS_HOST", "127.0.0.1")
PORT = int(os.environ.get("NAS_PORT", "8787"))
MAX_IMAGE_BYTES = int(os.environ.get("NAS_MAX_IMAGE_BYTES", str(30 * 1024 * 1024)))
MAX_JSON_BYTES = int(os.environ.get("NAS_MAX_JSON_BYTES", str(4 * 1024 * 1024)))
ADMIN_HTML_PATH = Path(os.environ.get("NAS_ADMIN_HTML", Path(__file__).with_name("nas_admin.html")))

SAFE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
DIGEST = re.compile(r"[0-9a-f]{64}")
MIME_EXT = {
    "image/jpeg": ".jpg", "image/jpg": ".jpeg", "image/png": ".png",
    "image/webp": ".webp", "image/gif": ".gif", "image/bmp": ".bmp",
}
LOCK = threading.RLock()
MOBILE_SESSIONS: dict[str, float] = {}
LOGIN_FAILURES: list[float] = []


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def require(condition: object, message: str) -> None:
    if not condition:
        raise ApiError(400, message)


def safe_id(value: str) -> str:
    require(isinstance(value, str) and SAFE_ID.fullmatch(value) and not value.endswith("."), "标识无效")
    return value


def digest(value: str) -> str:
    require(isinstance(value, str) and DIGEST.fullmatch(value), "图片 SHA-256 无效")
    return value


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def encode(payload: object) -> bytes:
    return json.dumps(payload, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()


def read_record(path: Path) -> tuple[dict, str]:
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
        payload, previous = record["payload"], record["previous"]
        revision = hashlib.sha256(previous.encode() + encode(payload)).hexdigest()
        if not isinstance(payload, dict) or record["revision"] != revision:
            raise ValueError
        return payload, revision
    except (KeyError, AttributeError, TypeError, ValueError, RecursionError) as exc:
        raise ApiError(409, "NAS 记录为旧格式或已损坏，请保留原目录并检查备份") from exc


def publish(path: Path, payload: dict, expected: str | None) -> str:
    # 调用方持锁。重试已完成的同一写入不产生新版本；回到旧内容仍须产生新版本。
    current = None
    raw = encode(payload)
    if path.exists():
        old, current = read_record(path)
        if encode(old) == raw:
            return current
    if current != expected:
        raise ApiError(412, "NAS 版本冲突，未覆盖远端数据")
    previous = current or ""
    revision = hashlib.sha256(previous.encode() + raw).hexdigest()
    atomic_write(path, encode({"previous": previous, "revision": revision, "payload": payload}))
    return revision


def image_dir(project_id: str, image_id: str) -> Path:
    return DATA_DIR / "projects" / project_id / "images" / image_id


def image_format(data: bytes, mime: str) -> bool:
    if mime == "image/webp":
        return data.startswith(b"RIFF") and data[8:12] == b"WEBP"
    signatures: dict[str, bytes | tuple[bytes, ...]] = {
        "image/png": b"\x89PNG\r\n\x1a\n", "image/jpeg": b"\xff\xd8\xff", "image/jpg": b"\xff\xd8\xff",
        "image/gif": (b"GIF87a", b"GIF89a"), "image/bmp": b"BM",
    }
    return data.startswith(signatures[mime])


def read_image(directory: Path, sha: str) -> tuple[bytes, str]:
    for mime, ext in MIME_EXT.items():
        path = directory / (sha + ext)
        if not path.is_file():
            continue
        if path.stat().st_size > MAX_IMAGE_BYTES:
            raise ApiError(409, "NAS 图片超过大小限制")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != sha or not image_format(data, mime):
            raise ApiError(409, "NAS 图片内容损坏或格式不符")
        return data, mime
    raise ApiError(404, "NAS 缺少指定版本的图片")


def store_image(directory: Path, sha: str, data: bytes, mime: str) -> None:
    require(hashlib.sha256(data).hexdigest() == sha and image_format(data, mime), "图片摘要或格式不匹配")
    with LOCK:
        try:
            _, stored_mime = read_image(directory, sha)
        except ApiError as exc:
            if exc.status != 404:
                raise
            atomic_write(directory / (sha + MIME_EXT[mime]), data)
        else:
            require(stored_mime == mime, "同一图片版本的类型不匹配")


def records(value: object, key: str = "id") -> Iterator[dict]:
    if not isinstance(value, list):
        raise ApiError(400, "记录列表无效")
    seen = set()
    for item in value:
        require(isinstance(item, dict) and isinstance(item.get(key), str) and item[key].strip()
                and item[key] not in seen, "记录标识缺失或重复")
        seen.add(item[key])
        yield item


def validate_profile(profile: object) -> None:
    require(isinstance(profile, dict) and isinstance(profile.get("unitFieldRequired"), bool)
            and all(isinstance(profile.get(k), str) and profile[k].strip()
                    for k in ("reportTitle", "exportFilePrefix", "unitFieldLabel")), "项目配置无效")


def validate_categories(record: dict) -> set[str]:
    ids = set()
    templates = set()
    for order, category in enumerate(records(record.get("categories")), 1):
        require(category.get("type") in ("checklist", "freestyle") and category.get("order") == order
                and isinstance(category.get("name"), str) and category["name"].strip(), "分类配置无效")
        ids.add(category["id"])
        for item in records(category.get("defaultItems")):
            require(item["id"] not in templates and isinstance(item.get("label"), str) and item["label"].strip()
                    and isinstance(item.get("required"), bool), "检查项模板无效")
            templates.add(item["id"])
    return ids


def validate_meta(meta: dict, record: dict) -> None:
    fields = ("projectCode", "projectName", "unitName", "reportDate")
    require(isinstance(meta, dict) and all(isinstance(meta.get(k), str) for k in fields)
            and all(type(record.get(k)) in (int, float) for k in ("createdAt", "updatedAt")), "项目元数据无效")
    if "profile" in record:
        validate_profile(record["profile"])


def validate_project(payload: dict, project_id: str) -> None:
    doc = payload.get("document")
    if set(payload) != {"document", "images"} or not isinstance(doc, dict) or doc.get("id") != project_id:
        raise ApiError(400, "系统标识或清单结构不匹配")
    meta = doc.get("meta")
    validate_meta(meta, doc)
    require(isinstance(meta.get("systemName"), str) and doc.get("archive") is None, "系统无效或已归档")
    if doc.get("groupId") is not None:
        safe_id(doc["groupId"])
    categories = validate_categories(doc)
    refs = set()
    for asset in records(doc.get("assets")):
        require(isinstance(asset.get("name"), str) and isinstance(asset.get("categoryId"), str)
                and asset["categoryId"] in categories, "资产或所属分类无效")
        for item in records(asset.get("items")):
            require(isinstance(item.get("label"), str) and isinstance(item.get("required"), bool)
                    and "fromTemplateId" in item and isinstance(item["fromTemplateId"], (str, type(None))), "检查项无效")
            for ref in records(item.get("images")):
                key = safe_id(ref["id"])
                require(key not in refs and "data" not in ref and all(isinstance(ref.get(k), str)
                        for k in ("fileName", "caption", "uploadedAt")), "图片引用重复、无效或包含内联数据")
                refs.add(key)
    for entry in records(payload.get("images"), "imageId"):
        key = safe_id(entry["imageId"])
        require(key in refs and set(entry) == {"imageId", "size", "mimeType", "sha256"}, "图片清单与引用不匹配")
        refs.remove(key)
        data, mime = read_image(image_dir(project_id, key), digest(entry["sha256"]))
        require(type(entry["size"]) is int and len(data) == entry["size"] and mime == entry["mimeType"],
                "图片大小或类型不匹配")
    require(not refs, "清单缺少系统引用的图片")


def published_projects() -> Iterator[dict]:
    for path in sorted((DATA_DIR / "projects").glob("*/project.json")):
        project, revision = read_record(path)
        if project.get("document", {}).get("id") != path.parent.name:
            raise ApiError(409, "NAS 系统目录与记录不匹配")
        yield {**project, "revision": revision}


def health() -> dict:
    projects = images = 0
    for project in published_projects():
        projects += 1
        images += len(project["images"])
    return {"ok": True, "protocol": 2, "projectCount": projects, "imageCount": images}


def library() -> dict:
    groups, revisions = [], {}
    for path in sorted((DATA_DIR / "groups").glob("*.json")):
        group, revision = read_record(path)
        if group.get("id") != path.stem:
            raise ApiError(409, "NAS 项目组标识不匹配")
        groups.append(group)
        revisions[path.stem] = revision
    path = DATA_DIR / "presets/default.json"
    preset, preset_revision = read_record(path) if path.exists() else (None, None)
    return {"ok": True, "projects": list(published_projects()), "groups": groups, "groupRevisions": revisions,
            "defaultPreset": preset, "defaultPresetRevision": preset_revision}


def mobile_enabled() -> bool:
    writer = os.environ.get('NAS_WRITE_PASSWORD', '')
    reader = os.environ.get('NAS_READ_PASSWORD', '')
    return bool(os.environ.get('NAS_MOBILE') == '1' and writer.strip() and reader.strip() and writer != reader)


def current_login_code() -> tuple[str, int]:
    if not mobile_enabled():
        raise ApiError(403, '未启用手机采集')
    # 使用独立随机密钥，命令行和服务进程共享，不从读写密码推导验证码。
    path = DATA_DIR / '.mobile-key'
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as out:
                out.write(secrets.token_bytes(32))
        except FileExistsError:
            pass
    key = path.read_bytes()
    require(len(key) == 32, '手机采集密钥不可用')
    window = int(time.time()) // 60
    value = hmac.digest(key, f'picture-ocr-login:{window}'.encode(), 'sha256')
    return f'{int.from_bytes(value[:4], "big") % 1000000:06d}', (window + 1) * 60


def mobile_targets(payload: dict) -> dict:
    return {ref['id']: (asset['id'], item['id']) for asset in payload['document']['assets']
            for item in asset['items'] for ref in item['images']}


def check_mobile_merge(old: dict, new: dict) -> None:
    if 'mobile' not in old:
        return
    targets = mobile_targets(new)
    images = {m['imageId']: m for m in new['images']}
    previous = {m['imageId']: m for m in old['images']}
    for row in old['mobile']['uploads']:
        key = row['ref']['id']
        if targets.get(key) != (row['assetId'], row['itemId']) or images.get(key) != previous[key]:
            raise ApiError(412, '手机照片尚未同步，未覆盖远端数据')


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PictureOcrNas"
    sys_version = ""
    timeout = 60

    def log_message(self, fmt: str, *args: object) -> None:
        return

    def _send(self, status: int, body: bytes, content_type: str = "application/json; charset=utf-8", extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, payload: object) -> None:
        self._send(status, encode(payload))

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"ok": False, "error": message})

    def _read_body(self, limit: int) -> bytes:
        require(not self.headers.get("Transfer-Encoding") and len(self.headers.get_all("Content-Length", [])) == 1,
                "请求必须指定内容长度")
        length = int(self.headers["Content-Length"])
        if length > limit:
            raise ApiError(413, "请求超过大小限制")
        require(length > 0, "请求内容为空")
        body = self.rfile.read(length)
        require(len(body) == length, "请求内容不完整")
        return body

    def _authorize(self, admin: bool) -> bool:
        writer = os.environ.get("NAS_WRITE_PASSWORD", "")
        reader = os.environ.get("NAS_READ_PASSWORD", "")
        if not writer.strip() or not reader.strip() or writer == reader:
            raise ApiError(503, "NAS 读写密码和只读密码必须分别配置且不能相同")
        scheme, _, token = self.headers.get("Authorization", "").partition(" ")
        try:
            value = base64.b64decode(token, validate=True) if scheme.lower() == "basic" else b""
        except ValueError:
            value = b""
        is_writer = hmac.compare_digest(value, f"writer:{writer}".encode())
        is_reader = hmac.compare_digest(value, f"reader:{reader}".encode())
        if not (is_writer or is_reader):
            self._send(401, encode({"ok": False, "error": "NAS 账号或密码错误"}), extra={
                "WWW-Authenticate": 'Basic realm="NAS", charset="UTF-8"',
            })
            return False
        if (admin and not is_reader) or (self.command == "PUT" and not is_writer):
            raise ApiError(403, "当前账号无权执行此操作")
        if self.command not in ("GET", "HEAD", "PUT"):
            raise ApiError(405, "不支持此操作")
        return True

    def _expected_revision(self) -> str | None:
        create = self.headers.get_all("If-None-Match", [])
        match = self.headers.get_all("If-Match", [])
        if create == ["*"] and not match:
            return None
        if not create and len(match) == 1 and re.fullmatch(r'"[0-9a-f]{64}"', match[0]):
            return match[0][1:-1]
        raise ApiError(412, "需要有效的 NAS 版本条件，请使用新版客户端")

    def _record(self, kind: str, key: str, path: Path, listing: bool = False) -> None:
        if self.command != "PUT":
            with LOCK:
                if not path.is_file():
                    raise ApiError(404, "NAS 记录不存在")
                payload, revision = read_record(path)
            if kind == "projects":
                if listing:
                    result = {"ok": True, "images": payload["images"]}
                    if 'mobile' in payload:
                        result.update(mobile=payload['mobile'], revision=revision)
                    payload = result
                else:
                    payload = payload['document']
            self._send(200, encode(payload), extra={"ETag": f'"{revision}"'})
            return
        expected = self._expected_revision()
        payload = json.loads(self._read_body(MAX_JSON_BYTES).decode())
        require(isinstance(payload, dict), "请求必须是 JSON 对象")
        with LOCK:
            if kind == "projects":
                validate_project(payload, key)
                if path.exists():
                    check_mobile_merge(read_record(path)[0], payload)
            elif kind == "groups":
                require(payload.get("id") == key, "项目组标识不匹配")
                validate_meta(payload, payload)
            else:
                require(type(payload.get("version")) is int and payload["version"] == 1
                        and isinstance(payload.get("name"), str) and payload["name"].strip(), "默认预设无效")
                validate_profile(payload.get("profile"))
                validate_categories(payload)
            revision = publish(path, payload, expected)
        self._json(200, {"ok": True, "revision": revision})

    def _image(self, directory: Path, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True).get("sha256", [])
        require(len(values) == 1, "必须指定唯一的图片 SHA-256")
        sha = digest(values[0])
        if self.command == "PUT":
            mime = self.headers.get_content_type()
            if mime not in MIME_EXT:
                raise ApiError(415, "不支持的图片类型")
            data = self._read_body(MAX_IMAGE_BYTES)
            store_image(directory, sha, data, mime)
            self._json(200, {"ok": True, "imageId": directory.name, "size": len(data), "mimeType": mime, "sha256": sha})
        else:
            data, mime = read_image(directory, sha)
            self._send(200, data, mime)

    def _mobile(self, parts: list[str], query: str) -> None:
        if not mobile_enabled():
            raise ApiError(403, '未启用手机采集')
        jar = SimpleCookie()
        try:
            jar.load(self.headers.get('Cookie', ''))
        except CookieError:
            raise ApiError(401, '会话无效')
        token = jar['nas_mobile'].value if 'nas_mobile' in jar else ''
        now = time.time()
        with LOCK:
            authenticated = MOBILE_SESSIONS.get(token, 0) > now
        if parts == ['auth', 'status'] and self.command == 'GET':
            self._json(200, dict(ok=True, configured=True, authenticated=authenticated))
            return
        if parts in (['auth', 'login'], ['auth', 'logout']) and self.command == 'POST':
            require(self.headers.get_content_type() == 'application/json', '需要 JSON 请求')
            login = parts[-1] == 'login'
            body = json.loads(self._read_body(1024)) if login else {}
            with LOCK:
                if login:
                    LOGIN_FAILURES[:] = [t for t in LOGIN_FAILURES if t > now - 300]
                    if len(LOGIN_FAILURES) >= 8:
                        raise ApiError(429, '尝试过多，请稍后重试')
                    code = body.get('code') if isinstance(body, dict) else None
                    if not isinstance(code, str) or not re.fullmatch('[0-9]{6}', code) or not hmac.compare_digest(code, current_login_code()[0]):
                        LOGIN_FAILURES.append(now)
                        raise ApiError(401, '验证码错误或已过期')
                    for expired in [k for k, expiry in MOBILE_SESSIONS.items() if expiry <= now]:
                        del MOBILE_SESSIONS[expired]
                    token = secrets.token_urlsafe(32)
                    MOBILE_SESSIONS[token] = now + 604800
                else:
                    MOBILE_SESSIONS.pop(token, None)
                    token = ''
            cookie = f'nas_mobile={token}; Path=/api/nas/; Secure; HttpOnly; SameSite=Strict; Max-Age={604800 if login else 0}'
            self._send(200, encode({'ok': True}), extra={'Set-Cookie': cookie})
            return
        if not authenticated:
            raise ApiError(401, '请重新登录')
        if parts == ['mobile', 'library'] and self.command == 'GET':
            with LOCK:
                result = library()
            self._json(200, {'ok': True, 'projects': result['projects'], 'groups': result['groups']})
            return
        if len(parts) not in (4, 5) or parts[:2] != ['mobile', 'projects'] or parts[3] != 'images':
            raise ApiError(404, '接口不存在')
        key = safe_id(parts[2])
        path = DATA_DIR / 'projects' / key / 'project.json'
        if len(parts) == 5 and self.command == 'GET':
            image = safe_id(parts[4])
            with LOCK:
                payload, _ = read_record(path)
                meta = next((m for m in payload['images'] if m['imageId'] == image), None)
            if not meta:
                raise ApiError(404, '图片不存在')
            data, mime = read_image(image_dir(key, image), digest(meta['sha256']))
            self._send(200, data, mime)
            return
        if len(parts) != 4 or self.command != 'POST' or self.headers.get('X-Evidence-Mobile') != '1':
            raise ApiError(403, '不允许此操作')
        args = parse_qs(query)
        asset, item, image = [safe_id(args.get(k, [''])[0]) for k in ('assetId', 'itemId', 'imageId')]
        mime = self.headers.get_content_type()
        require(mime in MIME_EXT, '图片类型无效')
        data = self._read_body(MAX_IMAGE_BYTES)
        sha = hashlib.sha256(data).hexdigest()
        meta = dict(imageId=image, mimeType=mime, size=len(data), sha256=sha)
        with LOCK:
            if not path.is_file():
                raise ApiError(404, '系统不存在')
            payload, rev = read_record(path)
            doc = payload['document']
            require(doc['id'] == key and doc.get('archive') is None, '系统不可写')
            target = next((i for a in doc['assets'] if a['id'] == asset for i in a['items'] if i['id'] == item), None)
            require(target is not None, '检查项不存在')
            if image in mobile_targets(payload):
                if meta not in payload['images'] or mobile_targets(payload)[image] != (asset, item):
                    raise ApiError(409, '图片标识冲突')
                read_image(image_dir(key, image), sha)
                ref = next(r for r in target['images'] if r['id'] == image)
            else:
                name = unquote(self.headers.get('X-File-Name', ''))[:200].replace('\\', '/').split('/')[-1]
                ref = dict(id=image, fileName=name or image + MIME_EXT[mime], caption='', uploadedAt=datetime.now(timezone.utc).isoformat())
                target['images'].append(ref)
                payload['images'].append(meta)
                doc['updatedAt'] = max(doc['updatedAt'] + 1, int(time.time() * 1000))
                pending = payload.setdefault('mobile', dict(base=rev, uploads=[]))
                pending['uploads'].append(dict(assetId=asset, itemId=item, ref=ref, previous=rev))
                require(len(encode(payload)) <= MAX_JSON_BYTES, '项目清单过大')
                store_image(image_dir(key, image), sha, data, mime)
                publish(path, payload, rev)
        self._json(200, dict(ok=True, image=ref))

    def _route(self) -> None:
        url = urlsplit(self.path)
        if url.path.startswith(('/api/nas/mobile/', '/api/nas/auth/')):
            self._mobile([unquote(p) for p in url.path.removeprefix('/api/nas/').split('/')], url.query)
            return
        admin = url.path in ("/", "/admin", "/admin/")
        if not self._authorize(admin):
            return
        reading = self.command != "PUT"
        if admin and reading:
            if url.path == "/":
                self._send(302, b"", extra={"Location": "/admin/"})
            else:
                self._send(200, ADMIN_HTML_PATH.read_bytes(), "text/html; charset=utf-8", {"X-Frame-Options": "DENY"})
            return
        if not url.path.startswith("/api/nas/"):
            raise ApiError(404, "接口不存在")
        parts = [unquote(p) for p in url.path.removeprefix("/api/nas/").split("/")]
        if reading and parts in (["health"], ["library"]):
            with LOCK:
                result = health() if parts == ["health"] else library()
            self._json(200, result)
        elif len(parts) >= 2 and parts[0] == "projects":
            key = safe_id(parts[1])
            if len(parts) == 4 and parts[2] == "images":
                self._image(image_dir(key, safe_id(parts[3])), url.query)
            elif len(parts) == 2 or (reading and parts[2:] == ["images"]):
                self._record("projects", key, DATA_DIR / "projects" / key / "project.json", len(parts) == 3)
            else:
                raise ApiError(404, "接口不存在")
        elif len(parts) == 2 and parts[0] == "groups":
            key = safe_id(parts[1])
            self._record("groups", key, DATA_DIR / "groups" / f"{key}.json")
        elif parts == ["presets", "default"]:
            self._record("presets", "default", DATA_DIR / "presets/default.json")
        else:
            raise ApiError(404, "接口不存在")

    def do_GET(self) -> None:
        try:
            self._route()
        except ApiError as exc:
            self._error(exc.status, str(exc))
        except (ValueError, RecursionError):
            self._error(400, "请求格式无效")
        except OSError:
            self._error(500, "NAS 文件读写失败")

    do_HEAD = do_POST = do_PUT = do_DELETE = do_GET


def main() -> None:
    if sys.argv[1:] == ['generate-code']:
        if not mobile_enabled():
            sys.exit('请先配置读写密码并设置 NAS_MOBILE=1')
        print(current_login_code()[0])
        return
    for name in ("projects", "groups", "presets"):
        (DATA_DIR / name).mkdir(parents=True, exist_ok=True)
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        print(f"[nas-api] listening on {HOST}:{server.server_port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
