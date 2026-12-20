import argparse
from datetime import datetime
import json
import os
import re
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from html import escape
from threading import Event, Lock, Thread
from urllib.parse import urlsplit, unquote
import subprocess

from codex import Codex, BUCKETS, RATES

ROOT = Path(__file__).parent
snapshot = ({}, {"sessions": [], "buckets": BUCKETS, "loading": True, "issues": 0})

SETTINGS_FILE = ROOT / ".settings.json"
DEFAULT_SETTINGS = {"log_scan_seconds": 2, "chart_refresh_seconds": 2}
settings_lock = Lock()
settings_changed = Event()

def validate_settings(values):
    if not isinstance(values, dict) or values.keys() != DEFAULT_SETTINGS.keys():
        raise ValueError("Both intervals are required.")
    if any(type(value) is not int or not 1 <= value <= 300 for value in values.values()):
        raise ValueError("Enter whole seconds between 1 and 300.")
    return values

def load_settings():
    try:
        return validate_settings(json.loads(SETTINGS_FILE.read_text()))
    except FileNotFoundError:
        return DEFAULT_SETTINGS.copy()
    except (OSError, ValueError) as exc:
        print(f"Using default refresh settings: {exc}", flush=True)
        return DEFAULT_SETTINGS.copy()

settings = load_settings()

def save_settings(values):
    global settings
    validate_settings(values)
    with settings_lock:
        temporary = SETTINGS_FILE.with_suffix(".tmp")
        temporary.write_text(json.dumps(values, indent=2) + "\n")
        temporary.replace(SETTINGS_FILE)
        settings = values
        settings_changed.set()

def watch(adapters):
    global snapshot
    cache = {}
    previous_titles = {}
    while True:
        settings_changed.clear()
        visible = {}
        for adapter in adapters:
            for path in adapter.paths():
                try:
                    stat = path.stat()
                except OSError:
                    continue
                key = (adapter.name, path)
                signature = (stat.st_ino, stat.st_size, stat.st_mtime_ns)
                entry = cache.get(key)
                if entry is None or entry[0] != signature:
                    try:
                        entry = (signature, adapter.read(path))
                    except (OSError, subprocess.CalledProcessError, ValueError):
                        entry = (signature, None)
                visible[key] = entry
        titles = {adapter.name: adapter.titles() for adapter in adapters
                  if hasattr(adapter, "titles")}
        if visible != cache or titles != previous_titles or snapshot[1]["loading"]:
            previous_titles = titles
            cache = visible
            sessions = {}
            issues = 0
            for _, session in cache.values():
                if session is None:
                    issues += 1
                    continue
                old = sessions.get(session["id"])
                if old is None or (session["end"], len(session["events"])) > (old["end"], len(old["events"])):
                    saved_title = titles.get(session["agent"], {}).get(session["id"])
                    sessions[session["id"]] = dict(session, title=saved_title) if saved_title else session
            summaries = []
            daily = {}
            for session in sorted(sessions.values(), key=lambda s: s["end"], reverse=True):
                summary = {k: v for k, v in session.items() if k not in ("events", "compactions", "messages", "tools")}
                summary["tokens"] = sum(sum(e["tokens"]) for e in session["events"])
                priced = [e["costs"] for e in session["events"] if e["costs"] is not None]
                summary["estimated_cost"] = sum(map(sum, priced)) if priced else None
                summary["unpriced_tokens"] = sum(sum(e["tokens"]) for e in session["events"] if e["costs"] is None)
                summary["event_count"] = len(session["events"])
                summaries.append(summary)
                for event in session["events"]:
                    if not event["at"]:
                        continue
                    # Keep hourly UTC offsets out of the calendar bucketing by using local dates.
                    try:
                        date = datetime.fromisoformat(event["at"]).astimezone().date().isoformat()
                    except ValueError:
                        continue
                    key = (date, event["model"])
                    row = daily.setdefault(key, dict(at=date, model=event["model"],
                                                    tokens=[0]*len(BUCKETS), costs=[0]*len(BUCKETS), unpriced=0,
                                                    write_rates={}))
                    rate = event.get("write_rate")
                    if rate is not None:
                        row["write_rates"][rate] = row["write_rates"].get(rate, 0) + event["tokens"][2]
                    for i, tokens in enumerate(event["tokens"]):
                        row["tokens"][i] += tokens
                        if event["costs"] is not None:
                            row["costs"][i] += event["costs"][i]
                    if event["costs"] is None:
                        row["unpriced"] += sum(event["tokens"])
            snapshot = (sessions, dict(sessions=summaries, daily=list(daily.values()),
                                       buckets=BUCKETS, loading=False, issues=issues))
        settings_changed.wait(settings["log_scan_seconds"])

def pricing_order(model):
    match = re.match(r"gpt-(\d+)(?:\.(\d+))?(?:\.(\d+))?", model)
    version = tuple(-int(part or 0) for part in match.groups()) if match else (0, 0, 0)
    return (*version, model)

def pricing_page(overview):
    observed = {row["model"] for row in overview.get("daily", [])}
    rows = []
    for model in sorted(observed | RATES.keys(), key=pricing_order):
        rates = RATES.get(model)
        if rates is None:
            rows.append(f'<tr><th scope="row">{escape(model)}</th>'
                        '<td colspan="4">Rate unavailable</td></tr>')
            continue
        rates = rates[:1] if rates[0] == rates[1] else rates
        for i, (input_rate, read_rate, output_rate) in enumerate(rates):
            tier = "" if i == 0 else ' <small>Long context</small>'
            cells = "".join(f"<td>${value:,.4f}".rstrip("0").rstrip(".") + "</td>"
                            for value in (input_rate, read_rate, input_rate * 1.25, output_rate))
            rows.append(f'<tr><th scope="row">{escape(model)}{tier}</th>{cells}</tr>')
    return (ROOT / "pricing.html").read_text().replace("<!-- rates -->", "".join(rows)).encode()

class Handler(BaseHTTPRequestHandler):
    def send_body(self, body, kind, status=200):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, value, status=200):
        self.send_body(json.dumps(value).encode(), "application/json", status)

    def do_POST(self):
        if urlsplit(self.path).path != "/api/settings":
            self.send_error(404)
            return
        origin = self.headers.get("Origin")
        if origin and origin != "http://" + self.headers.get("Host", ""):
            self.send_json({"error": "Save settings from the local dashboard."}, 403)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_json({"error": "Expected JSON settings."}, 415)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1024:
                raise ValueError("Invalid settings size.")
            values = json.loads(self.rfile.read(length))
            save_settings(values)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, 400)
        except OSError:
            self.send_json({"error": "Could not write the settings file."}, 500)
        else:
            self.send_json(values)

    def do_GET(self):
        path = urlsplit(self.path).path
        sessions, overview = snapshot
        if path in ("/pricing", "/cost"):
            self.send_body(pricing_page(overview), "text/html; charset=utf-8")
        elif path == "/icon.png":
            self.send_body((ROOT / "icon.png").read_bytes(), "image/png")
        elif path == "/api/settings":
            self.send_json(settings)
        elif path == "/api/overview":
            self.send_json({**overview, "chart_refresh_seconds": settings["chart_refresh_seconds"]})
        elif path.startswith("/api/session/"):
            session = sessions.get(unquote(path.removeprefix("/api/session/")))
            if session is None:
                self.send_error(404)
            else:
                self.send_body(json.dumps(session).encode(), "application/json")
        else:
            assets = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
                      "/pricing.js": ("pricing.js", "text/javascript"),
                      "/docs": ("docs.html", "text/html"),
                      "/settings": ("settings.html", "text/html"),
                      "/settings.js": ("settings.js", "text/javascript"),
                      "/style.css": ("style.css", "text/css")}
            if path not in assets:
                self.send_error(404)
                return
            name, kind = assets[path]
            self.send_body((ROOT / name).read_bytes(), kind + "; charset=utf-8")

    def log_message(self, *_):
        pass

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=4387)
    parser.add_argument("--codex-home", default=os.environ.get("CODEX_HOME", Path.home()/".codex"))
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    Thread(target=watch, args=([Codex(args.codex_home)],), daemon=True).start()
    print(f"ai-token-usage is running at http://127.0.0.1:{args.port}", flush=True)
    server.serve_forever()
