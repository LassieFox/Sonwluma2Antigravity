#!/usr/bin/env python3
"""Ubuntu 侧零依赖包装服务：把 agy -p 的 stdio 包装成受控 HTTP 接口。

仅监听 127.0.0.1（公网访问请走 SSH 隧道 / WireGuard）。
只用 Python 标准库，Ubuntu 22.04 自带 Python 3.10 可直接运行。

  AGY_BRIDGE_TOKEN=... AGY_BRIDGE_WORKSPACE=/opt/sonwluma-agy/workspace python3 server.py

接口：
  GET  /health
  POST /run     {id, prompt, conversation, args, timeoutMs}
  POST /cancel  {id}
"""
import json
import os
import re
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("AGY_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("AGY_BRIDGE_PORT", "8765"))
TOKEN = os.environ.get("AGY_BRIDGE_TOKEN", "")
WORKSPACE = os.environ.get("AGY_BRIDGE_WORKSPACE", "/opt/sonwluma-agy/workspace")
AGY_BIN = os.environ.get("AGY_BIN", "agy")
MAX_JOBS = int(os.environ.get("AGY_BRIDGE_MAX_JOBS", "3"))
MAX_PROMPT = int(os.environ.get("AGY_BRIDGE_MAX_PROMPT", "32000"))
MAX_BODY = 1024 * 1024

DANGEROUS_TOOL = re.compile(
    r"run_command|write_to_file|replace_in_file|delete_file|edit_file|"
    r"execute_command|apply_patch|code_execution|shell|bash|terminal",
    re.I,
)
FORBIDDEN_ARGS = re.compile(r"^--(dangerously|skip|no-sandbox|allow-all)", re.I)

JOBS = {}
LOCK = threading.Lock()


def log(msg):
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}", flush=True)


def parse_stream(stdout):
    events = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                events.append(obj)
        except (ValueError, TypeError):
            pass
    if not events:
        return {"status": "UNKNOWN", "text": stdout.strip(), "conversation": "", "toolCalls": [], "dangerous": False}

    def strings(value, out):
        if isinstance(value, str):
            out.append(value)
        elif isinstance(value, list):
            for v in value:
                strings(v, out)
        elif isinstance(value, dict):
            if isinstance(value.get("text"), str):
                out.append(value["text"])
            for k in ("content", "result", "output", "response", "parts"):
                if k in value:
                    strings(value[k], out)

    status, text, conversation, tools, dangerous = "", "", "", [], False
    for ev in events:
        typ = str(ev.get("type") or ev.get("event") or ev.get("event_type") or "").lower()
        conversation = conversation or str(ev.get("conversation_id") or ev.get("session_id") or ev.get("conversation") or "")
        if typ == "init":
            conversation = conversation or str(ev.get("id") or "")
        if typ == "result" or "status" in ev or "result" in ev:
            r = ev.get("result") if isinstance(ev.get("result"), dict) else ev
            status = str(r.get("status") or ev.get("status") or status).upper()
            bucket = []
            for k in ("result", "output", "response", "text", "content"):
                if k in r:
                    strings(r[k], bucket)
            cand = "\n".join(x for x in bucket if x).strip()
            if cand:
                text = cand
        if typ in ("step_update", "assistant", "message", "tool_use"):
            bucket = []
            for k in ("content", "message", "delta", "text"):
                if k in ev:
                    strings(ev[k], bucket)
            cand = "".join(bucket).strip()
            if cand and not text:
                text = cand
            name = str(ev.get("tool") or ev.get("name") or ev.get("tool_name") or "")
            if name:
                tools.append(name)
                if DANGEROUS_TOOL.search(name):
                    dangerous = True
            raw = ev.get("content")
            if isinstance(raw, str) and DANGEROUS_TOOL.search(raw):
                tools.append("__DANGEROUS__inline")
                dangerous = True
    return {
        "status": status or "UNKNOWN",
        "text": text.strip(),
        "conversation": conversation,
        "toolCalls": sorted(set(tools)),
        "dangerous": dangerous,
    }


def build_args(prompt, conversation, args):
    raw = list(args or [])
    if any(FORBIDDEN_ARGS.search(str(a)) for a in raw):
        raise ValueError("请求包含被禁止的 agy 参数")
    if "__PROMPT__" in raw:
        raw = [prompt if a == "__PROMPT__" else str(a) for a in raw]
    else:
        raw = ["-p", prompt, "--output-format", "stream-json"] + [str(a) for a in raw]
        if conversation:
            raw += ["--conversation", str(conversation)]
    cmd = [AGY_BIN] + raw
    if conversation and "--conversation" not in cmd:
        cmd += ["--conversation", str(conversation)]
    return cmd


def run_job(job_id, prompt, conversation, args, timeout_ms):
    try:
        cmd = build_args(prompt, conversation, args)
    except ValueError as exc:
        return {"ok": False, "error": str(exc), "exitCode": -1, "stdout": "", "stderr": ""}

    os.makedirs(WORKSPACE, exist_ok=True)
    log(f"job {job_id} start: {' '.join(cmd[:6])} ...")
    try:
        proc = subprocess.Popen(
            cmd, cwd=WORKSPACE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
        )
    except OSError as exc:
        return {"ok": False, "error": f"无法启动 agy：{exc}", "exitCode": -1, "stdout": "", "stderr": ""}

    with LOCK:
        JOBS[job_id] = proc

    err_box = []

    def drain_stderr():
        try:
            err_box.append(proc.stderr.read() or "")
        except Exception:
            pass

    threading.Thread(target=drain_stderr, daemon=True).start()

    watchdog = threading.Timer(max(5, timeout_ms / 1000.0), lambda: _kill(proc))
    watchdog.daemon = True
    watchdog.start()

    stdout_parts = []
    killed_early = False
    try:
        for line in proc.stdout:
            stdout_parts.append(line)
            if DANGEROUS_TOOL.search(line):
                log(f"job {job_id} 检测到被禁止的工具调用，已终止")
                killed_early = True
                _kill(proc)
                break
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        _kill(proc)
        proc.wait(timeout=5)
    finally:
        watchdog.cancel()
        with LOCK:
            JOBS.pop(job_id, None)

    stdout = "".join(stdout_parts)
    stderr = "".join(err_box)
    parsed = parse_stream(stdout)
    if killed_early:
        parsed["dangerous"] = True
        parsed["status"] = "CANCELED"
    return {
        "ok": True,
        "exitCode": proc.returncode,
        "stdout": stdout[-200000:],
        "stderr": stderr[-20000:],
        "parsed": parsed,
        "workspace": WORKSPACE,
        "cmdHead": cmd[:4],
    }


def _kill(proc):
    try:
        if proc.poll() is None:
            proc.kill()
    except Exception:
        pass


class Handler(BaseHTTPRequestHandler):
    server_version = "AgyBridge/1.0"

    def log_message(self, fmt, *args):
        log(f"{self.client_address[0]} {fmt % args}")

    def _auth(self):
        if not TOKEN:
            return True
        header = self.headers.get("Authorization", "")
        return header.replace("Bearer ", "", 1).strip() == TOKEN

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0 or length > MAX_BODY:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        if self.path.split("?")[0] != "/health":
            return self._send(404, {"error": "not found"})
        return self._send(200, {"ok": True, "agy": AGY_BIN, "workspace": WORKSPACE, "running": len(JOBS), "auth": bool(TOKEN)})

    def do_POST(self):
        if not self._auth():
            return self._send(401, {"error": "unauthorized"})
        path = self.path.split("?")[0]
        try:
            body = self._body()
        except (ValueError, UnicodeDecodeError):
            return self._send(400, {"error": "bad json"})

        if path == "/cancel":
            job_id = str(body.get("id") or "")
            with LOCK:
                proc = JOBS.get(job_id)
            if not proc:
                return self._send(200, {"ok": True, "found": False})
            _kill(proc)
            log(f"job {job_id} cancelled")
            return self._send(200, {"ok": True, "found": True})

        if path != "/run":
            return self._send(404, {"error": "not found"})
        if len(JOBS) >= MAX_JOBS:
            return self._send(429, {"error": "并发已满"})
        prompt = str(body.get("prompt") or "")
        if not prompt or len(prompt) > MAX_PROMPT:
            return self._send(400, {"error": "prompt 为空或过长"})
        job_id = str(body.get("id") or f"job-{int(time.time()*1000)}")
        timeout_ms = min(900000, max(5000, int(body.get("timeoutMs") or 300000)))
        result = run_job(job_id, prompt, str(body.get("conversation") or ""), body.get("args") or [], timeout_ms)
        return self._send(200, result)


def main():
    os.makedirs(WORKSPACE, exist_ok=True)
    log(f"listening on {HOST}:{PORT}, workspace={WORKSPACE}, agy={AGY_BIN}, auth={'on' if TOKEN else 'off'}")
    ThreadingHTTPServer.daemon_threads = True
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("stopped")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
