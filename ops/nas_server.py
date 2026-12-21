#!/usr/bin/env python3
"""Lightweight NAS storage backend for picture_ocr (Plan A mirror).

Stores project metadata JSON and image files under DATA_DIR:
  projects/<projectId>/project.json
  projects/<projectId>/images/<imageId>.<ext>
  groups/<groupId>.json
  presets/default.json
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

DATA_DIR = Path(os.environ.get("NAS_DATA_DIR", "/data"))
HOST = os.environ.get("NAS_HOST", "0.0.0.0")
PORT = int(os.environ.get("NAS_PORT", "8787"))
MAX_IMAGE_BYTES = int(os.environ.get("NAS_MAX_IMAGE_BYTES", str(30 * 1024 * 1024)))
MAX_JSON_BYTES = int(os.environ.get("NAS_MAX_JSON_BYTES", str(4 * 1024 * 1024)))
ADMIN_HTML_PATH = Path(os.environ.get("NAS_ADMIN_HTML", "/app/nas_admin.html"))

SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MIME_EXT = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
}
EXT_MIME = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
}
LOCK = threading.RLock()


def safe_id(value: str) -> str:
    value = unquote(value or "")
    if not SAFE_ID.match(value) or value in (".", ".."):
        raise ValueError("invalid id")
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


def project_dir(project_id: str) -> Path:
    return DATA_DIR / "projects" / project_id


def images_dir(project_id: str) -> Path:
    return project_dir(project_id) / "images"


def group_file(group_id: str) -> Path:
    return DATA_DIR / "groups" / f"{group_id}.json"


def preset_file() -> Path:
    return DATA_DIR / "presets" / "default.json"


def list_images(project_id: str) -> list[dict]:
    directory = images_dir(project_id)
    if not directory.is_dir():
        return []
    result = []
    for entry in sorted(directory.iterdir()):
        if not entry.is_file() or entry.name.startswith("."):
            continue
        stem, ext = os.path.splitext(entry.name)
        if ext.lower() not in EXT_MIME:
            continue
        try:
            size = entry.stat().st_size
        except OSError:
            continue
        result.append({
            "imageId": stem,
            "mimeType": EXT_MIME[ext.lower()],
            "size": size,
        })
    return result


def find_image_file(project_id: str, image_id: str) -> Path | None:
    directory = images_dir(project_id)
    if not directory.is_dir():
        return None
    for ext in EXT_MIME:
        candidate = directory / f"{image_id}{ext}"
        if candidate.is_file():
            return candidate
    return None



def validate_project_document(payload: object, project_id: str) -> None:
    if not isinstance(payload, dict) or payload.get("id") != project_id:
        raise ValueError("project id mismatch")
    meta = payload.get("meta")
    if not isinstance(meta, dict) or not all(isinstance(meta.get(k), str) for k in ("projectCode", "projectName", "unitName", "systemName", "reportDate")):
        raise ValueError("invalid project document: meta")
    for key in ("createdAt", "updatedAt"):
        value = payload.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"invalid project document: {key}")
    if not isinstance(payload.get("categories"), list) or not isinstance(payload.get("assets"), list):
        raise ValueError("invalid project document: categories/assets")
    group_id = payload.get("groupId")
    if group_id is not None and (not isinstance(group_id, str) or not group_id):
        raise ValueError("invalid project document: groupId")
    archive = payload.get("archive")
    if archive is not None and not isinstance(archive, dict):
        raise ValueError("invalid project document: archive")


def validate_group_document(payload: object, group_id: str) -> None:
    if not isinstance(payload, dict) or payload.get("id") != group_id:
        raise ValueError("group id mismatch")
    if not all(isinstance(payload.get(k), str) for k in ("projectCode", "projectName", "unitName", "reportDate")):
        raise ValueError("invalid group document")
    for key in ("createdAt", "updatedAt"):
        value = payload.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"invalid group document: {key}")


def validate_preset_document(payload: object) -> None:
    if not isinstance(payload, dict) or payload.get("version") != 1 or not isinstance(payload.get("name"), str) or not payload.get("name", "").strip():
        raise ValueError("invalid preset document")
    if not isinstance(payload.get("categories"), list) or not isinstance(payload.get("profile"), dict):
        raise ValueError("invalid preset document")

def write_json(path: Path, payload: object) -> None:
    raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    atomic_write(path, raw)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PictureOcrNas"
    sys_version = ""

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
        self._send(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"))

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"ok": False, "error": message})

    def _read_body(self, limit: int) -> bytes:
        length = int(self.headers.get("Content-Length") or "0")
        if length < 0 or length > limit:
            raise ValueError("payload too large")
        if length == 0:
            return b""
        return self.rfile.read(length)

    def _read_json(self) -> object:
        raw = self._read_body(MAX_JSON_BYTES)
        try:
            return json.loads(raw.decode("utf-8")) if raw else {}
        except Exception as exc:
            raise ValueError(f"invalid json: {exc}") from exc

    def _segments(self) -> list[str]:
        path = urlsplit(self.path).path
        prefix = "/api/nas/"
        if not path.startswith(prefix):
            raise KeyError("not found")
        parts = [unquote(p) for p in path[len(prefix):].split("/") if p != ""]
        return parts

    def _handle(self, method: str) -> None:
        raw_path = urlsplit(self.path).path
        if method in ("GET", "HEAD") and raw_path in ("/", "/admin", "/admin/"):
            if raw_path == "/":
                self._send(302, b"", "text/plain; charset=utf-8", {"Location": "/admin/"})
                return
            try:
                data = ADMIN_HTML_PATH.read_bytes()
            except OSError:
                self._error(404, "admin page not found")
                return
            self._send(200, data, "text/html; charset=utf-8", {"X-Frame-Options": "DENY"})
            return
        try:
            parts = self._segments()
        except KeyError:
            self._error(404, "not found")
            return
        try:
            if parts == ["health"] and method in ("GET", "HEAD"):
                with LOCK:
                    project_count = sum(1 for p in (DATA_DIR / "projects").glob("*/project.json")) if (DATA_DIR / "projects").is_dir() else 0
                    image_count = 0
                    for p in (DATA_DIR / "projects").glob("*/images/*") if (DATA_DIR / "projects").is_dir() else []:
                        if p.is_file():
                            image_count += 1
                self._json(200, {"ok": True, "projectCount": project_count, "imageCount": image_count})
                return

            if parts == ["library"] and method in ("GET", "HEAD"):
                projects = []
                pdir = DATA_DIR / "projects"
                if pdir.is_dir():
                    for entry in sorted(pdir.iterdir()):
                        if not entry.is_dir() or not SAFE_ID.match(entry.name):
                            continue
                        doc_file = entry / "project.json"
                        if not doc_file.is_file():
                            continue
                        try:
                            document = json.loads(doc_file.read_text(encoding="utf-8"))
                        except Exception:
                            continue
                        projects.append({"document": document, "images": list_images(entry.name)})
                groups = []
                gdir = DATA_DIR / "groups"
                if gdir.is_dir():
                    for entry in sorted(gdir.glob("*.json")):
                        try:
                            groups.append(json.loads(entry.read_text(encoding="utf-8")))
                        except Exception:
                            continue
                preset = None
                pf = preset_file()
                if pf.is_file():
                    try:
                        preset = json.loads(pf.read_text(encoding="utf-8"))
                    except Exception:
                        preset = None
                self._json(200, {"ok": True, "projects": projects, "groups": groups, "defaultPreset": preset})
                return

            if len(parts) >= 2 and parts[0] == "projects":
                project_id = safe_id(parts[1])
                if len(parts) == 2:
                    if method == "GET":
                        doc_file = project_dir(project_id) / "project.json"
                        if not doc_file.is_file():
                            self._error(404, "project not found")
                            return
                        self._send(200, doc_file.read_bytes())
                        return
                    if method == "PUT":
                        payload = self._read_json()
                        validate_project_document(payload, project_id)
                        with LOCK:
                            write_json(project_dir(project_id) / "project.json", payload)
                        self._json(200, {"ok": True})
                        return
                    if method == "DELETE":
                        with LOCK:
                            target = project_dir(project_id)
                            if target.exists():
                                shutil.rmtree(target)
                        self._json(200, {"ok": True})
                        return
                    self._error(405, "method not allowed")
                    return

                if len(parts) == 3 and parts[2] == "images" and method in ("GET", "HEAD"):
                    with LOCK:
                        images = list_images(project_id)
                    self._json(200, {"ok": True, "images": images})
                    return

                if len(parts) == 4 and parts[2] == "images":
                    image_id = safe_id(parts[3])
                    if method == "GET" or method == "HEAD":
                        with LOCK:
                            file_path = find_image_file(project_id, image_id)
                            if not file_path:
                                self._error(404, "image not found")
                                return
                            mime = EXT_MIME.get(file_path.suffix.lower(), "application/octet-stream")
                            data = file_path.read_bytes()
                        self._send(200, data, mime)
                        return
                    if method == "PUT":
                        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                        ext = MIME_EXT.get(content_type)
                        if not ext:
                            self._error(415, "unsupported image type")
                            return
                        data = self._read_body(MAX_IMAGE_BYTES)
                        if not data:
                            self._error(400, "empty image")
                            return
                        with LOCK:
                            directory = images_dir(project_id)
                            directory.mkdir(parents=True, exist_ok=True)
                            existing = find_image_file(project_id, image_id)
                            target = directory / f"{image_id}{ext}"
                            atomic_write(target, data)
                            if existing and existing != target:
                                try:
                                    existing.unlink()
                                except OSError:
                                    pass
                        self._json(200, {"ok": True, "imageId": image_id, "size": len(data), "mimeType": content_type})
                        return
                    if method == "DELETE":
                        with LOCK:
                            existing = find_image_file(project_id, image_id)
                            if existing:
                                try:
                                    existing.unlink()
                                except OSError:
                                    pass
                        self._json(200, {"ok": True})
                        return
                    self._error(405, "method not allowed")
                    return

            if len(parts) == 2 and parts[0] == "groups":
                group_id = safe_id(parts[1])
                path = group_file(group_id)
                if method == "GET":
                    if not path.is_file():
                        self._error(404, "group not found")
                        return
                    self._send(200, path.read_bytes())
                    return
                if method == "PUT":
                    payload = self._read_json()
                    validate_group_document(payload, group_id)
                    with LOCK:
                        write_json(path, payload)
                    self._json(200, {"ok": True})
                    return
                if method == "DELETE":
                    with LOCK:
                        try:
                            path.unlink()
                        except FileNotFoundError:
                            pass
                    self._json(200, {"ok": True})
                    return
                self._error(405, "method not allowed")
                return

            if parts == ["presets", "default"]:
                path = preset_file()
                if method == "GET":
                    if not path.is_file():
                        self._error(404, "preset not found")
                        return
                    self._send(200, path.read_bytes())
                    return
                if method == "PUT":
                    payload = self._read_json()
                    validate_preset_document(payload)
                    with LOCK:
                        write_json(path, payload)
                    self._json(200, {"ok": True})
                    return
                if method == "DELETE":
                    with LOCK:
                        try:
                            path.unlink()
                        except FileNotFoundError:
                            pass
                    self._json(200, {"ok": True})
                    return
                self._error(405, "method not allowed")
                return

            self._error(404, "not found")
        except ValueError as exc:
            self._error(400, str(exc))
        except Exception as exc:
            print(f"[nas-api] error {method} {self.path}: {exc}", file=sys.stderr, flush=True)
            self._error(500, "internal error")

    def do_GET(self) -> None:
        self._handle("GET")

    def do_HEAD(self) -> None:
        self._handle("HEAD")

    def do_PUT(self) -> None:
        self._handle("PUT")

    def do_DELETE(self) -> None:
        self._handle("DELETE")


def main() -> None:
    for d in (DATA_DIR / "projects", DATA_DIR / "groups", DATA_DIR / "presets"):
        d.mkdir(parents=True, exist_ok=True)
    # Human-readable note for browsing the NAS folder.
    note = DATA_DIR / "README.txt"
    if not note.exists():
        note.write_text(
            "证据采集平台（picture_ocr）飞牛存储目录\n\n"
            "projects/<项目ID>/project.json  项目与检查项元数据\n"
            "projects/<项目ID>/images/       截图原文件\n"
            "groups/                         项目组\n"
            "presets/                        默认预设\n",
            encoding="utf-8",
        )
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"[nas-api] listening on {HOST}:{PORT}, data={DATA_DIR}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
