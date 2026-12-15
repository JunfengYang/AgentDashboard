#!/usr/bin/env python3
"""Local web server for the agent office dashboard.

    python3 server.py [--port 8787] [--host 127.0.0.1]

It serves the page in ./static and one read-only endpoint, /api/state. It
listens on the loopback address by default, because the state names your
sessions and project directories.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import collector

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
}

# One collection serves every browser tab that asks within this many seconds.
CACHE_SECONDS = 2.0

_lock = threading.Lock()
_cached: dict | None = None
_cached_at = 0.0


def current_state() -> dict:
    global _cached, _cached_at
    with _lock:
        if _cached is not None and time.time() - _cached_at < CACHE_SECONDS:
            return _cached
        try:
            state = collector.collect()
        except Exception as exc:  # the page shows the reason and keeps polling
            state = {"generatedAt": int(time.time() * 1000), "offices": [], "error": str(exc)}
        _cached, _cached_at = state, time.time()
        return state


def progress_for(query: dict) -> tuple[int, dict]:
    """Answer /api/progress, for a session or subagent the dashboard lists."""
    session_id = (query.get("session") or [""])[0]
    agent_id = (query.get("agent") or [""])[0]
    if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", session_id) or (agent_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", agent_id)):
        return 400, {"error": "参数不合法"}
    # Only ids the current state shows can be read; the id never reaches the
    # file system otherwise.
    for office in current_state().get("offices", []):
        for session in office["sessions"]:
            if session["sessionId"] != session_id:
                continue
            if agent_id and all(a["id"] != agent_id for a in session["subagents"]):
                return 404, {"error": "这个小组里没有这个子代理"}
            try:
                return 200, collector.progress(session_id, agent_id or None)
            except (LookupError, OSError) as exc:
                return 404, {"error": str(exc)}
    return 404, {"error": "没有这个 session"}


class Handler(BaseHTTPRequestHandler):
    server_version = "AgentDashboard/1.0"
    allowed_hosts: set[str] = set()

    def log_message(self, fmt, *args):  # keep the terminal quiet
        pass

    def _send(self, code: int, body: bytes, content_type: str):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        # Refuse requests addressed to another name, so a web page elsewhere
        # cannot reach this server through DNS rebinding.
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
        if self.allowed_hosts and host not in self.allowed_hosts:
            self._send(403, b"forbidden host", "text/plain; charset=utf-8")
            return

        parts = urlsplit(self.path)
        path = parts.path
        if path == "/api/progress":
            code, payload = progress_for(parse_qs(parts.query))
            self._send(code, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")
            return
        if path == "/api/state":
            body = json.dumps(current_state(), ensure_ascii=False).encode("utf-8")
            self._send(200, body, "application/json; charset=utf-8")
            return

        name = "index.html" if path == "/" else path.lstrip("/")
        full = os.path.normpath(os.path.join(STATIC_DIR, name))
        ext = os.path.splitext(full)[1]
        if not full.startswith(STATIC_DIR + os.sep) or ext not in CONTENT_TYPES or not os.path.isfile(full):
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        with open(full, "rb") as f:
            body = f.read()
        if name == "index.html":
            # Embed the current state so the first paint already shows the
            # offices. "<" is escaped so no session name can close the script.
            data = json.dumps(current_state(), ensure_ascii=False).replace("<", "\\u003c")
            script = f"<script>window.INITIAL_STATE = {data};</script>"
            body = body.replace(b"<!--INITIAL_STATE-->", script.encode("utf-8"))
        self._send(200, body, CONTENT_TYPES[ext])


def main():
    parser = argparse.ArgumentParser(description="Agent office dashboard")
    parser.add_argument("--host", default="127.0.0.1", help="address to listen on (default: loopback only)")
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args()

    loopback = {"127.0.0.1", "localhost", "::1"}
    if args.host in loopback:
        Handler.allowed_hosts = loopback
    else:
        print(f"注意: 正在监听 {args.host}，同网络的其他机器也能看到你的 session 名称和项目目录。")
        # Bound to one address: still accept only requests addressed to it.
        # A wildcard address has no single name to check against.
        if args.host not in ("0.0.0.0", "::"):
            Handler.allowed_hosts = {args.host.lower()}

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Agent 办公室已启动: http://{args.host}:{args.port}/  (Ctrl+C 退出)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print()


if __name__ == "__main__":
    main()
