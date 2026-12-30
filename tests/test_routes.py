"""Exercise real HTTP serialization using a local fixture instead of an inference server."""

import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from localrp.profiles import make_home
from localrp.service import Backend


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, payload))
        if self.server.fail:
            self.send_error(503)
            return
        message = {"role": "assistant", "content": "收到了。"}
        body = json.dumps({"choices": [{"message": message}]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class RouteTests(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        make_home(base, base.parent / "SillyTavern")
        http = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), Fixture))
        http.calls = []
        http.fail = False
        threading.Thread(target=http.serve_forever, daemon=True).start()
        self.addCleanup(http.shutdown)
        self.http = http
        for name in ("local", "daily"):
            cfg = {
                "enabled": True,
                "model": name,
                "api_key": "",
                "base_url": f"http://127.0.0.1:{http.server_port}/{name}/v1",
            }
            (base / f"{name}-api.json").write_text(json.dumps(cfg), encoding="utf8")
        self.be = Backend(base, 18900)
        for store in self.be.stores.values():
            self.addCleanup(store.db.close)
        self.session = {"actor": "demo.png", "thread": "trip", "name": "简宁"}

    def call(self, action, **data):
        return self.be.dispatch(
            self.be.mode, self.be.epoch, action, {"session": self.session, **data}
        )

    def send(self, text):
        live = self.call("status")
        meta = {**self.session, **live, "history": [{"role": "user", "text": text}]}
        return self.call(
            "generate",
            messages=[
                {"role": "system", "content": "局部扩展拼接内容"},
                {"role": "user", "content": text},
            ],
            localrp=meta,
        )

    def test_day_private_day(self):
        self.send("去海边吧。")
        self.call("switch")
        self.call("save", body="私下称呼=云朵")
        self.send("保密的暗号是蓝风铃。")
        self.call("share", body="出发时间=周六九点", confirm=True)
        self.call("switch")
        self.send("出发时间是什么？")

        calls = self.http.calls
        self.assertEqual(
            [path for path, data in calls],
            ["/daily/v1/chat/completions", "/local/v1/chat/completions", "/daily/v1/chat/completions"],
        )
        self.assertIn("蓝风铃", str(calls[1]))
        self.assertIn("周六九点", str(calls[2]))
        for text in ("蓝风铃", "云朵", "局部扩展拼接内容"):
            self.assertNotIn(text, str(calls[2]))

    def test_no_private_fallback(self):
        self.call("switch")
        self.http.fail = True
        with self.assertRaises(ValueError):
            self.send("保密的暗号是蓝风铃。")
        self.assertEqual([p for p, _ in self.http.calls], ["/local/v1/chat/completions"])
