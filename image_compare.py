#!/usr/bin/env python3
"""漫译校对：零第三方依赖的本地双栏图集对比工具。

启动后在独立应用窗口中并排显示两个文件夹里同名的图片，滚轮上下即可
同步切换左右图片。服务只监听 127.0.0.1，图片不会离开本机。
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

APP_NAME = "漫译校对"
APP_VERSION = "1.2.0"
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DEMO_LEFT = BASE_DIR / "demo" / "原文"
DEMO_RIGHT = BASE_DIR / "demo" / "译文"

IMAGE_MIME_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".jpe": "image/jpeg",
    ".jfif": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
}
IMAGE_EXTENSIONS = set(IMAGE_MIME_TYPES)
MAX_JSON_BYTES = 64 * 1024
DEFAULT_PER_SIDE = 4
MIN_PER_SIDE = 1
MAX_PER_SIDE = 9
_NUMBER_RE = re.compile(r"(\d+)")
_STATIC_ROUTES = {
    "/static/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/static/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/static/favicon.svg": ("favicon.svg", "image/svg+xml"),
}


class UserInputError(Exception):
    """可以直接展示给用户的输入错误。"""


def natural_key(value: str) -> tuple[Any, ...]:
    """把 1、2、10 按自然顺序排列，而不是 1、10、2。"""
    parts = _NUMBER_RE.split(value.casefold())
    return tuple(
        (0, int(part)) if part.isdigit() else (1, part)
        for part in parts
        if part != ""
    )


def normalize_folder_path(raw: str) -> Path:
    if not isinstance(raw, str):
        raise UserInputError("文件夹路径格式不正确")
    text = raw.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        text = text[1:-1].strip()
    if not text:
        raise UserInputError("请输入或选择文件夹路径")
    expanded = Path(os.path.expandvars(os.path.expanduser(text)))
    if not expanded.is_absolute():
        raise UserInputError("请输入完整路径，例如 D:\\漫画\\第1话\\原文")
    try:
        folder = Path(os.path.abspath(expanded))  # 保留 Junction 别名路径，不解析成真实目录名
    except OSError as exc:
        raise UserInputError(f"无法访问这个路径：{exc}") from exc
    if not folder.exists():
        raise UserInputError("找不到这个文件夹，请检查路径是否正确")
    if not folder.is_dir():
        raise UserInputError("这个路径不是文件夹，请选择文件夹而不是图片文件")
    return folder


def scan_folder(folder: Path) -> tuple[list[Path], list[str]]:
    """读取文件夹第一层的图片，按去掉扩展名后的名称自然排序。"""
    chosen: dict[str, Path] = {}
    warnings: list[str] = []
    try:
        entries = list(folder.iterdir())
    except PermissionError as exc:
        raise UserInputError("没有权限读取这个文件夹") from exc
    entries.sort(key=lambda item: natural_key(item.name))
    for entry in entries:
        if entry.name.startswith("."):
            continue
        try:
            if not entry.is_file():
                continue
        except OSError:
            continue
        if entry.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        key = entry.stem
        if key in chosen:
            warnings.append(
                f"“{key}”存在多个扩展名文件，已使用 {chosen[key].name}，忽略 {entry.name}"
            )
            continue
        chosen[key] = entry
    files = sorted(chosen.values(), key=lambda item: natural_key(item.stem))
    return files, warnings


def _file_payload(path: Path, token: str) -> dict[str, Any]:
    stat = path.stat()
    query = urlencode(
        {
            "token": token,
            "path": str(path),
            "v": f"{stat.st_mtime_ns}-{stat.st_size}",
        }
    )
    return {
        "key": path.stem,
        "name": path.name,
        "ext": path.suffix.lower(),
        "size": stat.st_size,
        "url": f"/api/image?{query}",
    }


def _alias_key(path: Path | str) -> str:
    """比较路径时不跟随 Junction/符号链接，保留用户传入的别名路径。"""
    return os.path.normcase(os.path.abspath(str(path)))


def sibling_payload(folder: Path) -> dict[str, Any]:
    """列出同一父目录下的其他文件夹，供路径下拉和上下切换使用。"""
    current = Path(os.path.abspath(folder))
    parent = current.parent
    folders: list[Path] = [current]
    if parent != current:
        try:
            discovered: list[Path] = []
            seen: set[str] = set()
            for entry in parent.iterdir():
                if entry.name.startswith("."):
                    continue
                try:
                    if not entry.is_dir():
                        continue
                except OSError:
                    continue
                alias = Path(os.path.abspath(entry))
                key = _alias_key(alias)
                if key in seen:
                    continue
                seen.add(key)
                discovered.append(alias)
            current_key = _alias_key(current)
            if all(_alias_key(item) != current_key for item in discovered):
                discovered.append(current)
            folders = sorted(discovered, key=lambda item: natural_key(item.name))
        except OSError:
            folders = [current]
    current_key = _alias_key(current)
    index = next(
        (i for i, item in enumerate(folders) if _alias_key(item) == current_key),
        0,
    )
    return {
        "parent": str(parent),
        "current": str(current),
        "folders": [
            {"name": item.name or str(item), "path": str(item)} for item in folders
        ],
        "index": index,
    }


def scan_payload(folder: Path, token: str) -> dict[str, Any]:
    files, warnings = scan_folder(folder)
    if not files:
        supported = "JPG、PNG、WebP、GIF、BMP、AVIF、SVG"
        raise UserInputError(f"文件夹内没有找到支持的图片（{supported}）")
    return {
        "path": str(folder),
        "name": folder.name or str(folder),
        "count": len(files),
        "files": [_file_payload(path, token) for path in files],
        "warnings": warnings,
        "siblings": sibling_payload(folder),
    }


def settings_path() -> Path:
    override = os.environ.get("MANGA_COMPARE_SETTINGS", "").strip()
    if override:
        return Path(override)
    base = os.environ.get("LOCALAPPDATA")
    root = Path(base) if base else Path.home() / ".config"
    return root / "MangaProofCompare" / "settings.json"


def load_settings() -> dict[str, int]:
    default = {"per_side": DEFAULT_PER_SIDE}
    try:
        raw = json.loads(settings_path().read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return default
    if not isinstance(raw, dict):
        return default
    per_side = raw.get("per_side")
    if isinstance(per_side, bool) or not isinstance(per_side, int):
        return default
    if not MIN_PER_SIDE <= per_side <= MAX_PER_SIDE:
        return default
    return {"per_side": per_side}


def save_settings(settings: dict[str, Any]) -> dict[str, int]:
    per_side = settings.get("per_side")
    if (
        isinstance(per_side, bool)
        or not isinstance(per_side, int)
        or not MIN_PER_SIDE <= per_side <= MAX_PER_SIDE
    ):
        raise ValueError("每侧页数必须是 1 到 9 的整数")
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        temp.write_text(
            json.dumps({"per_side": per_side}, ensure_ascii=False),
            encoding="utf-8",
        )
        os.replace(temp, path)
    finally:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
    return {"per_side": per_side}


def _initial_dialog_dir(candidate: str | None) -> str:
    if candidate and isinstance(candidate, str):
        text = candidate.strip().strip("\"'")
        if text:
            try:
                path = Path(os.path.expandvars(os.path.expanduser(text)))
                if path.is_dir():
                    return str(path)
                if path.parent.is_dir():
                    return str(path.parent)
            except OSError:
                pass
    return str(Path.home())


def _pick_folder_powershell(initial_dir: str) -> str | None:
    script = r"""
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择图片文件夹'
$dialog.ShowNewFolderButton = $false
if ($env:MANGA_COMPARE_INITIAL -and (Test-Path -LiteralPath $env:MANGA_COMPARE_INITIAL -PathType Container)) {
    $dialog.SelectedPath = $env:MANGA_COMPARE_INITIAL
}
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-10000, -10000)
$owner.ShowInTaskbar = $false
$result = $dialog.ShowDialog($owner)
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    [Console]::Write($dialog.SelectedPath)
}
"""
    env = os.environ.copy()
    env["MANGA_COMPARE_INITIAL"] = initial_dir
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        completed = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-STA",
                "-WindowStyle",
                "Hidden",
                "-Command",
                script,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=600,
            creationflags=flags,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError("无法打开系统文件夹选择窗口，请直接粘贴文件夹路径") from exc
    selected = completed.stdout.strip()
    return selected or None


def pick_folder(initial: str | None = None) -> str | None:
    """打开系统原生的文件夹选择窗口。"""
    initial_dir = _initial_dialog_dir(initial)
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        try:
            root.wm_attributes("-topmost", True)
            root.update_idletasks()
        except Exception:
            pass
        try:
            selected = filedialog.askdirectory(
                parent=root,
                title="选择图片文件夹",
                initialdir=initial_dir,
                mustexist=True,
            )
        finally:
            try:
                root.destroy()
            except Exception:
                pass
        if not selected:
            return None
        return str(Path(selected).resolve())
    except Exception:
        return _pick_folder_powershell(initial_dir)


class CompareServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], handler: type[BaseHTTPRequestHandler]):
        super().__init__(server_address, handler)
        self.token = secrets.token_urlsafe(24)
        self.shutdown_event = threading.Event()
        self.picker_lock = threading.Lock()
        self.debug = False

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


class CompareHandler(BaseHTTPRequestHandler):
    server: CompareServer
    protocol_version = "HTTP/1.1"
    server_version = "MangaCompare/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        if self.server.debug:
            super().log_message(fmt, *args)

    # ---------- helpers ----------
    def _authorized(self, query: dict[str, list[str]]) -> bool:
        supplied = self.headers.get("X-App-Token") or ""
        if not supplied:
            supplied = (query.get("token") or [""])[0]
        return bool(supplied) and secrets.compare_digest(supplied, self.server.token)

    def _security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        cache_control: str = "no-store",
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self._security_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", cache_control)
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _error(self, status: int, message: str) -> None:
        self._send_json(status, {"ok": False, "error": message})

    def _read_json(self) -> dict[str, Any]:
        raw_length = self.headers.get("Content-Length") or "0"
        try:
            length = int(raw_length)
        except ValueError as exc:
            raise UserInputError("请求格式不正确") from exc
        if length < 0 or length > MAX_JSON_BYTES:
            raise UserInputError("请求内容过大")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise UserInputError("请求格式不正确") from exc
        if not isinstance(data, dict):
            raise UserInputError("请求格式不正确")
        return data

    def _index_html(self) -> bytes:
        template = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
        page = template.replace("{{APP_TOKEN}}", self.server.token)
        return page.encode("utf-8")

    # ---------- GET ----------
    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        route = parsed.path
        query = parse_qs(parsed.query)

        if route == "/api/health":
            self._send_json(200, {"ok": True, "app": "manga-proof-compare", "version": APP_VERSION})
            return

        if route == "/api/settings":
            if not self._authorized(query):
                self._error(403, "访问令牌无效")
                return
            self._send_json(200, {"ok": True, **load_settings()})
            return

        if route == "/":
            supplied = (query.get("t") or [""])[0]
            if not supplied or not secrets.compare_digest(supplied, self.server.token):
                self._send_bytes(
                    403,
                    "访问令牌无效。请从启动器重新打开本工具。".encode("utf-8"),
                    "text/plain; charset=utf-8",
                )
                return
            self._send_bytes(
                200,
                self._index_html(),
                "text/html; charset=utf-8",
                extra_headers={
                    "Content-Security-Policy": (
                        "default-src 'self'; img-src 'self' data:; "
                        "style-src 'self' 'unsafe-inline'; script-src 'self'; "
                        "connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
                    )
                },
            )
            return

        if route in _STATIC_ROUTES:
            filename, content_type = _STATIC_ROUTES[route]
            asset = STATIC_DIR / filename
            if not asset.is_file():
                self._error(404, "静态资源不存在")
                return
            self._send_bytes(
                200,
                asset.read_bytes(),
                content_type,
                cache_control="no-cache",
            )
            return

        if route == "/api/image":
            if not self._authorized(query):
                self._error(403, "访问令牌无效")
                return
            raw_path = (query.get("path") or [""])[0]
            if not raw_path:
                self._error(400, "缺少图片路径")
                return
            try:
                image_path = Path(raw_path).resolve()
            except OSError:
                self._error(400, "图片路径无效")
                return
            if image_path.suffix.lower() not in IMAGE_EXTENSIONS:
                self._error(403, "只允许读取受支持的图片文件")
                return
            if not image_path.is_file():
                self._error(404, "图片不存在或已被移动")
                return
            content_type = IMAGE_MIME_TYPES.get(
                image_path.suffix.lower(),
                mimetypes.guess_type(image_path.name)[0] or "application/octet-stream",
            )
            try:
                stat = image_path.stat()
                body = image_path.read_bytes()
            except OSError:
                self._error(500, "读取图片失败")
                return
            self._send_bytes(
                200,
                body,
                content_type,
                cache_control="private, max-age=600",
                extra_headers={
                    "ETag": f'"{stat.st_mtime_ns}-{stat.st_size}"',
                },
            )
            return

        if route == "/api/demo":
            if not self._authorized(query):
                self._error(403, "访问令牌无效")
                return
            left_files, _ = scan_folder(DEMO_LEFT) if DEMO_LEFT.is_dir() else ([], [])
            right_files, _ = scan_folder(DEMO_RIGHT) if DEMO_RIGHT.is_dir() else ([], [])
            if not left_files or not right_files:
                self._error(404, "示例图集不存在")
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "left": str(DEMO_LEFT),
                    "right": str(DEMO_RIGHT),
                },
            )
            return

        self._error(404, "接口不存在")

    # ---------- POST ----------
    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        route = parsed.path
        query = parse_qs(parsed.query)
        if not self._authorized(query):
            self._error(403, "访问令牌无效")
            return

        if route == "/api/scan":
            try:
                data = self._read_json()
                folder = normalize_folder_path(data.get("path", ""))
                payload = scan_payload(folder, self.server.token)
            except UserInputError as exc:
                self._error(400, str(exc))
                return
            except Exception:
                self._error(500, "读取文件夹时发生意外错误")
                return
            self._send_json(200, {"ok": True, **payload})
            return

        if route == "/api/siblings":
            try:
                data = self._read_json()
                folder = normalize_folder_path(data.get("path", ""))
                payload = sibling_payload(folder)
            except UserInputError as exc:
                self._error(400, str(exc))
                return
            except Exception:
                self._error(500, "读取同级文件夹时发生意外错误")
                return
            self._send_json(200, {"ok": True, **payload})
            return

        if route == "/api/pick-folder":
            try:
                data = self._read_json()
            except UserInputError as exc:
                self._error(400, str(exc))
                return
            if not self.server.picker_lock.acquire(blocking=False):
                self._error(409, "已经有一个文件夹选择窗口打开，请先完成或关闭它")
                return
            try:
                selected = pick_folder(data.get("initial"))
                self._send_json(200, {"ok": True, "cancelled": not selected, "path": selected or ""})
            except RuntimeError as exc:
                self._error(500, str(exc))
            except Exception:
                self._error(500, "打开文件夹选择窗口失败，请直接粘贴路径")
            finally:
                self.server.picker_lock.release()
            return

        if route == "/api/settings":
            try:
                data = self._read_json()
                saved = save_settings({"per_side": data.get("per_side")})
            except UserInputError as exc:
                self._error(400, str(exc))
                return
            except ValueError as exc:
                self._error(400, str(exc))
                return
            except OSError:
                self._error(500, "保存设置失败，请检查本机配置目录是否可写")
                return
            self._send_json(200, {"ok": True, **saved})
            return

        if route == "/api/shutdown":
            try:
                self._read_json()
            except UserInputError:
                pass
            self._send_json(200, {"ok": True})
            self.server.shutdown_event.set()

            def _stop() -> None:
                time.sleep(0.15)
                self.server.shutdown()

            threading.Thread(target=_stop, daemon=True).start()
            return

        self._error(404, "接口不存在")


def create_server(port: int = 0, debug: bool = False) -> CompareServer:
    server = CompareServer(("127.0.0.1", port), CompareHandler)
    server.debug = debug
    return server


def find_chromium_browser() -> str | None:
    """寻找可用的 Edge / Chrome，用于打开无地址栏的独立应用窗口。"""
    candidates: list[Path | str] = []
    env_browser = os.environ.get("MANGA_COMPARE_BROWSER", "").strip()
    if env_browser:
        candidates.append(env_browser)

    if sys.platform.startswith("win"):
        roots = [
            os.environ.get("PROGRAMFILES(X86)"),
            os.environ.get("PROGRAMFILES"),
            os.environ.get("LOCALAPPDATA"),
        ]
        seen: set[str] = set()
        for root in roots:
            if not root or root in seen:
                continue
            seen.add(root)
            candidates.extend(
                [
                    Path(root) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                    Path(root) / "Google" / "Chrome" / "Application" / "chrome.exe",
                ]
            )
    elif sys.platform == "darwin":
        candidates.extend(
            [
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
            ]
        )
    else:
        for name in (
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
        ):
            found = shutil.which(name)
            if found:
                candidates.append(found)

    for candidate in candidates:
        try:
            if Path(candidate).is_file():
                return str(candidate)
        except OSError:
            continue
    return None


def launch_browser(url: str) -> tuple[subprocess.Popen[bytes] | None, str | None]:
    """优先用 Chromium 的 --app 模式打开独立窗口，失败则回退默认浏览器。"""
    browser = find_chromium_browser()
    if browser:
        profile_dir = tempfile.mkdtemp(prefix="manga-compare-profile-")
        args = [
            browser,
            f"--app={url}",
            f"--user-data-dir={profile_dir}",
            "--window-size=1440,920",
            "--window-position=70,50",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-mode",
            "--disable-features=Translate,msEdgeTranslate",
        ]
        try:
            process = subprocess.Popen(
                args,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return process, profile_dir
        except OSError:
            shutil.rmtree(profile_dir, ignore_errors=True)
    try:
        webbrowser.open(url, new=1)
    except Exception:
        pass
    return None, None


def safe_print(*args: Any) -> None:
    if sys.stdout is None:
        return
    try:
        print(*args, flush=True)
    except Exception:
        pass


def run(
    port: int = 0,
    no_browser: bool = False,
    debug: bool = False,
    left: str | None = None,
    right: str | None = None,
) -> int:
    if not STATIC_DIR.is_dir():
        safe_print(f"错误：找不到界面资源目录 {STATIC_DIR}")
        return 2

    server = create_server(port=port, debug=debug)
    actual_port = server.server_port
    # 注意：严禁对传入路径使用 Path.resolve()，否则会把 NTFS Junction 别名解析回真实敏感目录名！
    # abspath 只做规范化、不跟随链接目标，保证 --left 传别名 b<n> 时全程仍是干净别名路径。
    params = [("t", server.token)]
    if left:
        params.append(("left", os.path.normpath(os.path.abspath(left))))
    if right:
        params.append(("right", os.path.normpath(os.path.abspath(right))))
    url = f"http://127.0.0.1:{actual_port}/?{urlencode(params)}"
    public_url = f"http://127.0.0.1:{actual_port}/?t={server.token}"

    if no_browser:
        safe_print(f"{APP_NAME} 已启动：{public_url}")
        safe_print("按 Ctrl+C 退出。")
        try:
            server.serve_forever(poll_interval=0.25)
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
        return 0

    thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.25},
        daemon=True,
    )
    thread.start()
    process, profile_dir = launch_browser(url)
    safe_print(f"{APP_NAME} 已启动：{public_url}")

    try:
        if process is not None:
            while process.poll() is None and not server.shutdown_event.is_set():
                time.sleep(0.2)
            if server.shutdown_event.is_set() and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    process.kill()
        else:
            while not server.shutdown_event.wait(0.5):
                pass
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown_event.set()
        try:
            server.shutdown()
        except Exception:
            pass
        server.server_close()
        if profile_dir:
            shutil.rmtree(profile_dir, ignore_errors=True)
    return 0


def configure_console() -> None:
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def main(argv: list[str] | None = None) -> int:
    configure_console()
    parser = argparse.ArgumentParser(
        description="漫译校对：本地双栏图集对比工具（零第三方依赖）"
    )
    parser.add_argument("--port", type=int, default=0, help="本地端口，默认自动选择空闲端口")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开窗口，仅启动本地服务")
    parser.add_argument("--debug", action="store_true", help="输出请求日志，便于排查问题")
    parser.add_argument("--left", type=str, default=None, help="启动时自动填入并载入左侧（原图）文件夹路径")
    parser.add_argument("--right", type=str, default=None, help="启动时自动填入并载入右侧（译文）文件夹路径")
    parser.add_argument("--version", action="version", version=f"%(prog)s {APP_VERSION}")
    args = parser.parse_args(argv)
    if args.port < 0 or args.port > 65535:
        parser.error("端口必须在 0 到 65535 之间")
    return run(port=args.port, no_browser=args.no_browser, debug=args.debug, left=args.left, right=args.right)


if __name__ == "__main__":
    raise SystemExit(main())
