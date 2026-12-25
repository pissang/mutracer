"""Exercise the worker's real HTTP client without installing the RunPod SDK."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

with patch.dict(sys.modules, {"runpod": Mock(), "runpod.serverless.utils": Mock()}), \
     patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
    from serverless import handler


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.responses = []
        requests, responses = self.requests, self.responses

        class Server(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path, self.headers.get("User-Agent")))
                status, body, length = responses.pop(0)
                self.send_response(status)
                self.send_header("Content-Length", str(length))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Server)
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/"
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_identifies_worker_for_assets_and_shot(self):
        self.responses.extend([(200, b"mesh", 4), (200, b"{}", 2)])
        command, shot = handler.prepare({"files": {"data/a.bin": self.url + "a"},
                                         "shotUrl": self.url + "shot"}, self.root)
        self.assertEqual(command, "mutracer")
        self.assertEqual((self.root / "data/a.bin").read_bytes(), b"mesh")
        self.assertEqual(shot.read_bytes(), b"{}")
        self.assertEqual(len(self.requests), 2)
        for _, agent in self.requests:
            self.assertTrue(agent.startswith("MuTracer-Serverless/"))

    def test_forbidden_does_not_retry_or_disclose_url(self):
        self.responses.append((403, b"denied", 6))
        result = handler.handler({"input": {"command": "validate", "files": {
            "data/a.bin": self.url + "private?token=secret"}}})
        self.assertEqual(result, {"error": "Download failed for a.bin: HTTP 403"})
        self.assertEqual(len(self.requests), 1)

    @patch.object(handler.time, "sleep")
    def test_retry_replaces_partial_content(self, sleep):
        self.responses.extend([(503, b"", 0), (200, b"partial", 10), (200, b"new", 3)])
        target = self.root / "asset"
        handler.download(self.url, target)
        self.assertEqual(target.read_bytes(), b"new")
        self.assertEqual(sleep.call_count, 2)

    @patch.object(handler.time, "sleep")
    def test_persistent_truncation_fails(self, sleep):
        self.responses.extend([(200, b"x", 2)] * 3)
        with self.assertRaisesRegex(handler.JobError, "incomplete response"):
            handler.download(self.url, self.root / "asset")
        self.assertEqual(len(self.requests), 3)
        self.assertEqual(sleep.call_count, 2)


class RunTest(unittest.TestCase):
    def script(self, body: str) -> list[str]:
        return [sys.executable, "-c", "import json, sys, time\n" + body]

    def test_stops_a_run_that_does_not_exit_after_encoding(self):
        started = time.monotonic()
        events, log = handler.run({"id": "job"}, self.script(
            'print(json.dumps({"event": "frame", "frame": 0, "timing": {"convergeMs": 1}}), flush=True)\n'
            'print(json.dumps({"event": "encoded", "path": "out.mp4"}), flush=True)\n'
            'time.sleep(60)\n'), finish_timeout=0.5)
        self.assertLess(time.monotonic() - started, 30)
        self.assertEqual([e["event"] for e in events], ["frame", "encoded"])
        self.assertIn("did not exit", log[-1])

    def test_failed_run_reports_error(self):
        with self.assertRaisesRegex(handler.JobError, "bad pointer"):
            handler.run({"id": "job"}, self.script(
                'print(json.dumps({"code": 2, "message": "bad pointer"}), flush=True)\n'
                'sys.exit(2)\n'))

    def test_normal_exit_keeps_events(self):
        events, _ = handler.run({"id": "job"}, self.script(
            'print(json.dumps({"event": "summary", "ok": True}), flush=True)\n'))
        self.assertEqual(events, [{"event": "summary", "ok": True}])
