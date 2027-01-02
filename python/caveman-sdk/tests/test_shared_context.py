"""Real HTTP round-trip tests for the Python SDK shared-context surface."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import unquote

from caveman_cloud import Cave


def test_shared_context_put_and_get_round_trip_over_http() -> None:
    store: dict[str, str] = {}
    seen: list[tuple[str, str, str | None]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            seen.append(("POST", self.path, self.headers.get("Authorization")))
            assert self.path == "/sdk/v1/shared-context"
            store[body["session_key"]] = body["content"]
            payload = json.dumps({
                "session_key": body["session_key"],
                "bytes": len(body["content"].encode("utf-8")),
                "stored": True,
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:
            seen.append(("GET", self.path, self.headers.get("Authorization")))
            prefix = "/sdk/v1/shared-context/"
            assert self.path.startswith(prefix)
            key = unquote(self.path[len(prefix):])
            payload = json.dumps({"session_key": key, "content": store[key]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        cave = Cave(api_key="cave_live_test_key", base_url=f"http://127.0.0.1:{port}", agent="a")
        text = "héllo 🦴 multi-byte"
        put_res = cave.shared_context.put("h1", text)
        assert put_res["stored"] is True
        assert put_res["bytes"] == len(text.encode("utf-8"))

        get_res = cave.shared_context.get("h1")
        assert get_res["content"] == text
        assert seen == [
            ("POST", "/sdk/v1/shared-context", "Bearer cave_live_test_key"),
            ("GET", "/sdk/v1/shared-context/h1", "Bearer cave_live_test_key"),
        ]
    finally:
        server.shutdown()
        server.server_close()
