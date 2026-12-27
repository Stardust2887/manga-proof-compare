from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen

PROJECT_DIR = Path(__file__).resolve().parents[1]
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

import image_compare as app  # noqa: E402


def http_json(url: str, *, method: str = "GET", body: dict | None = None, token: str | None = None):
    data = None
    headers = {}
    if token is not None:
        headers["X-App-Token"] = token
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = Request(url, data=data, headers=headers, method=method)
    try:
        with urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        payload = exc.read().decode("utf-8")
        try:
            parsed = json.loads(payload)
        except json.JSONDecodeError:
            parsed = {"raw": payload}
        return exc.code, parsed


class ScanTests(unittest.TestCase):
    def test_natural_key_sorts_numbers(self) -> None:
        names = ["10.jpg", "2.jpg", "1.jpg", "11.jpg", "3.jpg"]
        self.assertEqual(
            sorted(names, key=app.natural_key),
            ["1.jpg", "2.jpg", "3.jpg", "10.jpg", "11.jpg"],
        )

    def test_scan_folder_filters_sorts_and_reports_duplicates(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            folder = Path(temp_dir)
            (folder / "10.webp").write_bytes(b"10")
            (folder / "2.png").write_bytes(b"2p")
            (folder / "2.jpg").write_bytes(b"2j")
            (folder / "1.jpg").write_bytes(b"1")
            (folder / "notes.txt").write_text("ignore", encoding="utf-8")
            (folder / ".hidden.png").write_bytes(b"hidden")
            (folder / "sub").mkdir()
            (folder / "sub" / "3.jpg").write_bytes(b"3")

            files, warnings = app.scan_folder(folder)

            self.assertEqual([path.stem for path in files], ["1", "2", "10"])
            self.assertEqual([path.name for path in files], ["1.jpg", "2.jpg", "10.webp"])
            self.assertEqual(len(warnings), 1)
            self.assertIn("2.png", warnings[0])

    def test_normalize_folder_path_accepts_quoted_path_and_rejects_bad_input(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            folder = Path(temp_dir).resolve()
            self.assertEqual(app.normalize_folder_path(f'  "{folder}"  '), folder)

            image = folder / "1.jpg"
            image.write_bytes(b"x")
            with self.assertRaisesRegex(app.UserInputError, "不是文件夹"):
                app.normalize_folder_path(str(image))
            with self.assertRaisesRegex(app.UserInputError, "完整路径"):
                app.normalize_folder_path("relative/folder")
            with self.assertRaisesRegex(app.UserInputError, "找不到"):
                app.normalize_folder_path(str(folder / "missing"))
            with self.assertRaisesRegex(app.UserInputError, "请输入"):
                app.normalize_folder_path("  ")

    def test_scan_payload_rejects_empty_folder(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            with self.assertRaisesRegex(app.UserInputError, "没有找到支持的图片"):
                app.scan_payload(Path(temp_dir), "token")

    def test_sibling_payload_sorts_folders_and_finds_index(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            parent = Path(temp_dir).resolve()
            for name in ("b10", "b2", "b1", ".cache"):
                (parent / name).mkdir()
            (parent / "note.txt").write_text("x", encoding="utf-8")
            current = parent / "b2"

            result = app.sibling_payload(current)

            self.assertEqual(app._alias_key(result["parent"]), app._alias_key(parent))
            self.assertEqual(app._alias_key(result["current"]), app._alias_key(current))
            self.assertEqual(
                [item["name"] for item in result["folders"]], ["b1", "b2", "b10"]
            )
            self.assertEqual(result["index"], 1)
            self.assertEqual(app._alias_key(result["folders"][1]["path"]), app._alias_key(current))

    def test_sibling_payload_at_root_contains_current_only(self) -> None:
        root = Path(tempfile.gettempdir()).anchor
        if not root:
            self.skipTest("No root path on this platform")
        result = app.sibling_payload(Path(root).resolve())
        self.assertEqual(len(result["folders"]), 1)
        self.assertEqual(result["index"], 0)

    def test_settings_load_save_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            settings_file = Path(temp_dir) / "nested" / "settings.json"
            with mock.patch.dict(os.environ, {"MANGA_COMPARE_SETTINGS": str(settings_file)}):
                self.assertEqual(app.load_settings(), {"per_side": 4})
                self.assertEqual(app.save_settings({"per_side": 9}), {"per_side": 9})
                self.assertEqual(app.load_settings(), {"per_side": 9})
                self.assertTrue(settings_file.is_file())

                settings_file.write_text("{broken", encoding="utf-8")
                self.assertEqual(app.load_settings(), {"per_side": 4})
                settings_file.write_text(json.dumps({"per_side": 0}), encoding="utf-8")
                self.assertEqual(app.load_settings(), {"per_side": 4})

                for invalid in (0, 10, "4", True, None, 4.5):
                    with self.assertRaises(ValueError):
                        app.save_settings({"per_side": invalid})

    def test_pick_folder_returns_selected_path(self) -> None:
        try:
            import tkinter  # noqa: F401
        except ImportError:
            self.skipTest("tkinter is not available on this platform")
        with tempfile.TemporaryDirectory() as temp_dir:
            folder = Path(temp_dir).resolve()
            with (
                mock.patch("tkinter.Tk") as tk_class,
                mock.patch("tkinter.filedialog.askdirectory", return_value=str(folder)) as ask,
            ):
                selected = app.pick_folder(str(folder))
            self.assertEqual(selected, str(folder))
            ask.assert_called_once()
            tk_class.return_value.destroy.assert_called_once()


class ServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.folder = Path(self.temp_dir.name)
        self.settings_file = self.folder / "settings.json"
        self.env_patcher = mock.patch.dict(
            os.environ, {"MANGA_COMPARE_SETTINGS": str(self.settings_file)}
        )
        self.env_patcher.start()

        (self.folder / "1.jpg").write_bytes(b"fake-jpeg-one")
        (self.folder / "2.png").write_bytes(b"fake-png-two")
        (self.folder / "10.webp").write_bytes(b"fake-webp-ten")
        (self.folder / "readme.txt").write_text("ignore", encoding="utf-8")
        self.empty_folder = self.folder / "empty"
        self.empty_folder.mkdir()

        self.server = app.create_server(port=0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.token = self.server.token

    def tearDown(self) -> None:
        self.server.shutdown_event.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.env_patcher.stop()
        self.temp_dir.cleanup()

    def test_health_and_index_token(self) -> None:
        status, health = http_json(f"{self.base}/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])

        request = Request(f"{self.base}/")
        with self.assertRaises(HTTPError) as ctx:
            urlopen(request, timeout=5)
        self.assertEqual(ctx.exception.code, 403)

        with urlopen(f"{self.base}/?t={self.token}", timeout=5) as response:
            html = response.read().decode("utf-8")
        self.assertEqual(response.status, 200)
        self.assertIn(f'<meta name="app-token" content="{self.token}">', html)
        self.assertNotIn("{{APP_TOKEN}}", html)
        self.assertIn('data-count="9"', html)
        self.assertIn('id="dockHint"', html)

    def test_scan_requires_token_and_returns_sorted_files(self) -> None:
        status, _ = http_json(f"{self.base}/api/scan", method="POST", body={"path": str(self.folder)})
        self.assertEqual(status, 403)

        status, data = http_json(
            f"{self.base}/api/scan",
            method="POST",
            body={"path": f'"{self.folder}"'},
            token=self.token,
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["count"], 3)
        self.assertEqual([item["key"] for item in data["files"]], ["1", "2", "10"])
        self.assertEqual(app._alias_key(data["path"]), app._alias_key(self.folder))
        self.assertIn("siblings", data)
        self.assertIn("folders", data["siblings"])
        self.assertGreaterEqual(len(data["siblings"]["folders"]), 1)

    def test_siblings_endpoint_requires_token_and_lists_neighbors(self) -> None:
        status, _ = http_json(
            f"{self.base}/api/siblings", method="POST", body={"path": str(self.folder)}
        )
        self.assertEqual(status, 403)

        first = self.folder / "b1"
        second = self.folder / "b2"
        third = self.folder / "b10"
        for item in (first, second, third):
            item.mkdir()

        status, data = http_json(
            f"{self.base}/api/siblings",
            method="POST",
            body={"path": str(second)},
            token=self.token,
        )
        self.assertEqual(status, 200)
        self.assertEqual(app._alias_key(data["current"]), app._alias_key(second))
        names = [item["name"] for item in data["folders"]]
        self.assertEqual(names, ["b1", "b2", "b10", "empty"])
        self.assertEqual(data["index"], 1)

        status, data = http_json(
            f"{self.base}/api/siblings",
            method="POST",
            body={"path": str(self.folder / "missing")},
            token=self.token,
        )
        self.assertEqual(status, 400)
        self.assertIn("找不到", data["error"])

    def test_scan_error_messages(self) -> None:
        status, data = http_json(
            f"{self.base}/api/scan",
            method="POST",
            body={"path": str(self.empty_folder)},
            token=self.token,
        )
        self.assertEqual(status, 400)
        self.assertIn("没有找到支持的图片", data["error"])

        status, data = http_json(
            f"{self.base}/api/scan",
            method="POST",
            body={"path": str(self.folder / "missing")},
            token=self.token,
        )
        self.assertEqual(status, 400)
        self.assertIn("找不到", data["error"])

    def test_image_endpoint_serves_only_authorized_supported_images(self) -> None:
        status, data = http_json(
            f"{self.base}/api/scan",
            method="POST",
            body={"path": str(self.folder)},
            token=self.token,
        )
        self.assertEqual(status, 200)
        image_url = self.base + data["files"][0]["url"]
        with urlopen(image_url, timeout=5) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get_content_type(), "image/jpeg")
            self.assertEqual(response.read(), b"fake-jpeg-one")

        parsed = urlparse(data["files"][0]["url"])
        query = parse_qs(parsed.query)
        bad_url = f"{self.base}/api/image?{urlencode({'token': self.token, 'path': str(self.folder / 'readme.txt')})}"
        with self.assertRaises(HTTPError) as ctx:
            urlopen(bad_url, timeout=5)
        self.assertEqual(ctx.exception.code, 403)
        self.assertTrue(query["token"])

    def test_demo_endpoint_points_to_two_ten_image_sets(self) -> None:
        status, data = http_json(f"{self.base}/api/demo", token=self.token)
        self.assertEqual(status, 200)
        left_files, _ = app.scan_folder(Path(data["left"]))
        right_files, _ = app.scan_folder(Path(data["right"]))
        self.assertEqual(len(left_files), 10)
        self.assertEqual(len(right_files), 10)
        self.assertEqual({p.stem for p in left_files}, {p.stem for p in right_files})

    def test_settings_endpoint_defaults_persists_and_validates(self) -> None:
        status, _ = http_json(f"{self.base}/api/settings")
        self.assertEqual(status, 403)
        status, _ = http_json(
            f"{self.base}/api/settings", method="POST", body={"per_side": 2}
        )
        self.assertEqual(status, 403)

        status, data = http_json(f"{self.base}/api/settings", token=self.token)
        self.assertEqual(status, 200)
        self.assertEqual(data["per_side"], 4)

        for invalid in (0, 10, "4", True, None, 4.5):
            status, data = http_json(
                f"{self.base}/api/settings",
                method="POST",
                body={"per_side": invalid},
                token=self.token,
            )
            self.assertEqual(status, 400)
            self.assertIn("1 到 9", data["error"])

        for valid in (1, 9, 4):
            status, data = http_json(
                f"{self.base}/api/settings",
                method="POST",
                body={"per_side": valid},
                token=self.token,
            )
            self.assertEqual(status, 200)
            self.assertEqual(data["per_side"], valid)
            self.assertEqual(app.load_settings()["per_side"], valid)
            self.assertTrue(self.settings_file.is_file())

    def test_shutdown_endpoint_stops_server(self) -> None:
        status, data = http_json(f"{self.base}/api/shutdown", method="POST", body={}, token=self.token)
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])
        self.thread.join(timeout=4)
        self.assertFalse(self.thread.is_alive())


if __name__ == "__main__":
    unittest.main(verbosity=2)
