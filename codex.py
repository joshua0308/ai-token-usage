"""Translate Codex rollouts into sessions and timestamped usage records."""
from collections import deque
import json
import re
from pathlib import Path
import subprocess

# Standard API rates per million tokens. Short and long context, respectively.
RATES = {
    "gpt-6.3-astra": ((8, .4, 40), (16, .8, 60)),
    "gpt-6.2-sol": ((2, .1, 10), (4, .2, 15)),
    "gpt-6.1-sol": ((2, .1, 10), (4, .2, 15)),
    "gpt-6-sol": ((2, .2, 10), (4, .4, 15)),
    "gpt-6-astra": ((10, 1, 50), (20, 2, 75)),
    "gpt-5.6-sol": ((5, .5, 30), (10, 1, 45)),
    "gpt-5.6-terra": ((2, .2, 12), (4, .4, 18)),
    "gpt-5.6-luna": ((.2, .02, 1.2), (.4, .04, 1.8)),
    "gpt-5.5": ((5, .5, 30), (10, 1, 45)),
    "gpt-5.4": ((2.5, .25, 15), (5, .5, 22.5)),
    "gpt-5.4-mini": ((.75, .075, 4.5),) * 2,
    "gpt-5.3-codex": ((1.75, .175, 14),) * 2,
    "gpt-5.2-codex": ((1.75, .175, 14),) * 2,
    "gpt-5.1-codex-max": ((1.25, .125, 10),) * 2,
    "gpt-5.1-codex": ((1.25, .125, 10),) * 2,
    "gpt-5.1-codex-mini": ((.25, .025, 2),) * 2,
    "gpt-5-codex": ((1.25, .125, 10),) * 2,
    "gpt-6.1-terra": ((1, .05, 5), (2, .1, 7.5)),
    "gpt-6-luna": ((.1, .01, .5), (.2, .02, .75)),
}
FIELDS = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens",
          "output_tokens", "reasoning_output_tokens")
BUCKETS = ("Input", "Cache read", "Cache write", "Output", "Reasoning")

def workspace_kind(cwd):
    if not cwd:
        return ""
    path = Path(cwd)
    codex_documents = Path.home() / "Documents" / "Codex"
    if path.is_relative_to(codex_documents):
        parts = path.relative_to(codex_documents).parts
        if len(parts) >= 2 and re.fullmatch(r"\d{4}-\d{2}-\d{2}", parts[0]):
            return "temporary"
    if any(path.is_relative_to(root) for root in
           ("/tmp", "/private/tmp", "/var/folders", "/private/var/folders")):
        return "temporary"
    return "directory"

class Codex:
    name = "Codex"

    def __init__(self, home):
        self.home = Path(home)

    def paths(self):
        for directory in ("sessions", "archived_sessions"):
            root = self.home / directory
            yield from root.rglob("*.jsonl")
            yield from root.rglob("*.jsonl.zst")

    def titles(self):
        titles = {}
        try:
            with (self.home / "session_index.jsonl").open("rb") as index:
                for line in index:
                    try:
                        entry = json.loads(line)
                    except (ValueError, UnicodeError):
                        continue
                    if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
                        continue
                    name = entry.get("thread_name")
                    if isinstance(name, str):
                        titles[entry["id"]] = name.strip()
        except OSError:
            pass
        return titles

    def read(self, path):
        if path.suffix == ".zst":
            data = subprocess.check_output(["zstd", "-dc", "--", str(path)],
                                           stderr=subprocess.DEVNULL)
        else:
            data = path.read_bytes()
        # A writer may still be appending the final record.
        if not data.endswith(b"\n") and path.suffix != ".zst":
            data = data[:data.rfind(b"\n") + 1]
        return self.parse(data.splitlines(), path.name)

    def parse(self, lines, filename):
        session = dict(id=filename.removesuffix(".zst").removesuffix(".jsonl"),
                       agent=self.name, start="", end="", title="", project="", workspace_kind="",
                       events=[], compactions=[], messages={}, tools={})
        previous = None
        model = "Unknown model"
        turn = None
        turn_aliases = {}
        seen = set()
        next_event_type = "Model continuation"
        prompt_preview = ""
        tool_names = {}
        follow_up_tools = {}
        pending_usage = deque(maxlen=32)
        for line in lines:
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            p = row.get("payload") or {}
            kind, subtype = row.get("type"), p.get("type", "")
            at = row.get("timestamp") or session["end"]
            session["end"] = at
            session["start"] = session["start"] or at
            if kind == "session_meta":
                session["id"] = p.get("id") or session["id"]
                cwd = p.get("cwd")
                session["project"] = Path(cwd or "").name
                session["workspace_kind"] = workspace_kind(cwd)
                session["start"] = p.get("timestamp") or session["start"]
            elif kind == "turn_context":
                model = p.get("model") or "Unknown model"
                turn = p.get("turn_id") or turn
                if p.get("root_turn_id") and turn:
                    turn_aliases[turn] = p["root_turn_id"]
            elif kind == "event_msg" and subtype in ("task_started", "turn_started"):
                turn = p.get("turn_id") or turn
            elif kind == "compacted" or (kind == "event_msg" and subtype == "context_compacted"):
                if at and at not in session["compactions"]:
                    session["compactions"].append(at)
                next_event_type = "After compaction"
            elif kind == "response_item":
                identity = p.get("id") or ((subtype, p["call_id"]) if p.get("call_id") else None)
                if identity and identity in seen:
                    continue
                if identity:
                    seen.add(identity)
                if subtype == "message":
                    role = p.get("role")
                    label = {"user": "Prompts", "assistant": "Assistant messages",
                             "developer": "Developer messages", "system": "System messages"}.get(role, "Messages")
                    if role == "user":
                        content = p.get("content") or []
                        texts = [part.get("text", "").strip() for part in content
                                 if part.get("type") == "input_text"]
                        actual_texts = [text for text in texts if text and not text.casefold().startswith(
                            ("# agents.md instructions", "<environment_context>", "<app-context>",
                             "<user_action>", "<turn_aborted>", "<subagent_notification>"))]
                        has_nontext_input = any(part.get("type") not in ("input_text", None)
                                                for part in content)
                        if not actual_texts and not has_nontext_input:
                            continue
                        next_event_type = "User prompt"
                        prompt_preview = " ".join(" ".join(actual_texts).split())
                        if len(prompt_preview) > 200:
                            prompt_preview = prompt_preview[:199].rstrip() + "…"
                        follow_up_tools.clear()
                        if not session["title"] and actual_texts:
                            session["title"] = " ".join(actual_texts[0].split())[:110]
                elif subtype.endswith("_call_output") or subtype.endswith("_call_result"):
                    label = "Tool results"
                    next_event_type = "Tool follow-up"
                    name = tool_names.get(p.get("call_id")) or p.get("name") or p.get("tool_name")
                    if name:
                        follow_up_tools[name] = None
                elif subtype.endswith("_call") or subtype.endswith("_tool_call"):
                    label = "Tool calls"
                    name = p.get("name") or subtype.removesuffix("_call").replace("_", " ")
                    if p.get("namespace"):
                        name = name if name.startswith(p["namespace"] + ".") else p["namespace"] + "." + name
                    if p.get("call_id"):
                        tool_names[p["call_id"]] = name
                    session["tools"][name] = session["tools"].get(name, 0) + 1
                else:
                    label = {"reasoning": "Reasoning items", "additional_tools": "Tool definitions"}.get(
                        subtype, subtype.replace("_", " ").capitalize() or "Other items")
                session["messages"][label] = session["messages"].get(label, 0) + 1
            elif kind == "token_usage_record":
                usage = p.get("usage") or {}
                counts = tuple(usage.get(field, 0) or 0 for field in FIELDS)
                if not any(counts):
                    continue
                record_model = p.get("model") or model
                event_type = "Approval review" if record_model == "codex-auto-review" else next_event_type
                pending_usage.append((counts, record_model, event_type, prompt_preview,
                                      list(follow_up_tools), p.get("root_turn_id") or p.get("turn_id")))
                if event_type != "Approval review":
                    next_event_type = "Model continuation"
                    prompt_preview = ""
                    follow_up_tools.clear()
            elif kind == "event_msg" and subtype == "token_count":
                info = p.get("info") or {}
                totals = info.get("total_token_usage")
                if not totals:
                    continue
                current = tuple(totals.get(field, 0) or 0 for field in FIELDS)
                last = tuple((info.get("last_token_usage") or {}).get(field, 0) or 0
                             for field in FIELDS)
                # The first snapshot may inherit history after a fork or resume.
                delta = last if previous is None else tuple(a-b for a, b in zip(current, previous))
                previous = current
                if not any(delta) or any(value < 0 for value in delta):
                    continue
                inp, read, write, out, reasoning = delta
                tokens = [max(0, inp-read-write), read, write, max(0, out-reasoning), reasoning]
                recorded = next((record for record in pending_usage if record[0] == delta), None)
                if recorded:
                    pending_usage.remove(recorded)
                    _, usage_model, event_type, preview, tools, event_turn = recorded
                else:
                    usage_model = model
                    event_type = "Approval review" if model == "codex-auto-review" else next_event_type
                    preview, tools = prompt_preview, list(follow_up_tools)
                    event_turn = turn_aliases.get(turn, turn)
                    if event_type != "Approval review":
                        next_event_type = "Model continuation"
                        prompt_preview = ""
                        follow_up_tools.clear()
                rates = RATES.get(usage_model)
                costs = None
                write_rate = None
                if rates:
                    input_rate, read_rate, output_rate = rates[inp > 272000]
                    # Rollouts do not expose cache retention, so estimate the default 30m write.
                    write_rate = 1.25 * input_rate
                    token_rates = (input_rate, read_rate, write_rate, output_rate, output_rate)
                    costs = [n * rate / 1_000_000 for n, rate in zip(tokens, token_rates)]
                session["events"].append(dict(at=at, model=usage_model, tokens=tokens,
                                              costs=costs, write_rate=write_rate, turn=event_turn,
                                              event_type=event_type,
                                              prompt_preview=preview if event_type == "User prompt" else "",
                                              follow_up_tools=tools if event_type == "Tool follow-up" else []))
        session["title"] = session["title"] or session["project"] or "Untitled session"
        return session
