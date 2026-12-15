"""Collect the state of local Claude Code sessions and their subagents.

Sessions come from `claude agents --json --all`. Subagents and the latest
activity come from the transcripts under ~/.claude/projects. Everything is read
only, and nothing leaves this machine.
"""

from __future__ import annotations

import glob
import json
import os
import shutil
import subprocess
import time
from datetime import datetime
from urllib.parse import urlparse

CLAUDE_HOME = os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR", "~/.claude"))
PROJECTS_DIR = os.path.join(CLAUDE_HOME, "projects")

# A subagent that has not finished and wrote to its transcript this recently
# is shown as working; a quiet one is shown as waiting.
SUBAGENT_ACTIVE_SECONDS = 120

TAIL_BYTES = 256 * 1024
TAIL_BYTES_RETRY = 2 * 1024 * 1024
HINT_MAX = 90

_transcript_paths: dict[str, str] = {}
_file_cache: dict[str, tuple[tuple[float, int], dict]] = {}


def find_claude() -> str | None:
    found = shutil.which("claude")
    if found:
        return found
    fallback = os.path.expanduser("~/.local/bin/claude")
    return fallback if os.access(fallback, os.X_OK) else None


def list_sessions() -> list[dict]:
    """Return the raw session list printed by the CLI."""
    claude = find_claude()
    if not claude:
        raise RuntimeError("找不到 claude 命令，请确认 Claude Code 已安装并在 PATH 中")
    proc = subprocess.run(
        [claude, "agents", "--json", "--all"],
        capture_output=True,
        text=True,
        timeout=30,
        stdin=subprocess.DEVNULL,
    )
    out = proc.stdout
    start = out.find("[")
    if proc.returncode != 0 or start < 0:
        detail = (proc.stderr or out).strip().splitlines()
        raise RuntimeError(
            "`claude agents --json` 失败: " + (detail[-1] if detail else f"exit {proc.returncode}")
        )
    return json.loads(out[start:])


def _to_ms(ts) -> int | None:
    if isinstance(ts, (int, float)):
        return int(ts)
    if isinstance(ts, str):
        try:
            return int(datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return None
    return None


def _clip(text) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= HINT_MAX else text[: HINT_MAX - 1] + "…"


def _tool_hint(tool: str, args: dict) -> str:
    """A short, human-readable note on what a tool call is about."""
    if not isinstance(args, dict):
        return ""
    if tool in ("Bash", "Agent", "Task"):
        return _clip(args.get("description"))
    if tool in ("Read", "Edit", "Write", "NotebookEdit"):
        return _clip(os.path.basename(str(args.get("file_path") or args.get("notebook_path") or "")))
    if tool in ("Grep", "Glob"):
        return _clip(args.get("pattern"))
    if tool == "WebFetch":
        return _clip(urlparse(str(args.get("url") or "")).netloc)
    if tool == "WebSearch":
        return _clip(args.get("query"))
    if tool == "Skill":
        return _clip(args.get("skill"))
    return ""


def _tail_entries(path: str, nbytes: int):
    """Yield the JSON entries of a transcript, newest first, from its tail."""
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        start = max(0, size - nbytes)
        f.seek(start)
        data = f.read()
    lines = data.split(b"\n")
    if start > 0:
        lines = lines[1:]  # the first line is cut in the middle
    for line in reversed(lines):
        if not line.strip():
            continue
        try:
            yield json.loads(line)
        except ValueError:
            continue


def _describe(entry: dict) -> dict | None:
    """Turn one transcript entry into an activity record, if it is one."""
    kind = entry.get("type")
    message = entry.get("message")
    if kind not in ("assistant", "user") or not isinstance(message, dict):
        return None
    content = message.get("content")
    blocks = content if isinstance(content, list) else []
    types = [b.get("type") for b in blocks if isinstance(b, dict)]
    if kind == "assistant":
        tools = [b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use"]
        if tools:
            last = tools[-1]
            name = str(last.get("name") or "")
            return {"kind": "tool", "tool": name, "hint": _tool_hint(name, last.get("input"))}
        if "text" in types:
            return {"kind": "reply", "tool": "", "hint": ""}
        if "thinking" in types:
            return {"kind": "thinking", "tool": "", "hint": ""}
        return None
    if "tool_result" in types:
        return {"kind": "tool_result", "tool": "", "hint": ""}
    return {"kind": "prompt", "tool": "", "hint": ""}


def _read_transcript(path: str) -> dict:
    """Latest activity and last timestamp of a transcript, cached by mtime."""
    try:
        st = os.stat(path)
    except OSError:
        return {"activity": None, "lastActivityAt": None}
    key = (st.st_mtime, st.st_size)
    cached = _file_cache.get(path)
    if cached and cached[0] == key:
        return cached[1]

    activity = None
    last_ts = None
    for nbytes in (TAIL_BYTES, TAIL_BYTES_RETRY):
        for entry in _tail_entries(path, nbytes):
            if last_ts is None:
                last_ts = _to_ms(entry.get("timestamp"))
            if activity is None:
                activity = _describe(entry)
            if activity is not None and last_ts is not None:
                break
        if activity is not None or st.st_size <= nbytes:
            break
    result = {"activity": activity, "lastActivityAt": last_ts or int(st.st_mtime * 1000)}
    _file_cache[path] = (key, result)
    return result


def _first_timestamp(path: str) -> int | None:
    try:
        with open(path, "rb") as f:
            line = f.readline(1024 * 1024)
        return _to_ms(json.loads(line).get("timestamp"))
    except (OSError, ValueError, AttributeError):
        return None


def _find_transcript(session_id: str) -> str | None:
    path = _transcript_paths.get(session_id)
    if path and os.path.exists(path):
        return path
    matches = glob.glob(os.path.join(PROJECTS_DIR, "*", session_id + ".jsonl"))
    if not matches:
        return None
    _transcript_paths[session_id] = matches[0]
    return matches[0]


def _subagents(transcript: str | None, session_id: str, session_alive: bool, now: float) -> list[dict]:
    if not transcript:
        return []
    folder = os.path.join(os.path.dirname(transcript), session_id, "subagents")
    result = []
    for meta_path in sorted(glob.glob(os.path.join(folder, "agent-*.meta.json"))):
        try:
            with open(meta_path, encoding="utf-8") as f:
                meta = json.load(f)
        except (OSError, ValueError):
            continue
        agent_id = os.path.basename(meta_path)[len("agent-"):-len(".meta.json")]
        log_path = meta_path[: -len(".meta.json")] + ".jsonl"
        info = _read_transcript(log_path)
        try:
            quiet_for = now - os.path.getmtime(log_path)
        except OSError:
            quiet_for = None

        if meta.get("finished"):
            status = "done"
        elif not session_alive:
            status = "interrupted"
        elif quiet_for is not None and quiet_for <= SUBAGENT_ACTIVE_SECONDS:
            status = "working"
        else:
            status = "waiting"

        result.append(
            {
                "id": agent_id,
                "type": meta.get("agentType") or "agent",
                "name": meta.get("name") or "",
                "description": _clip(meta.get("description")),
                "status": status,
                "depth": meta.get("spawnDepth") or 1,
                "background": meta.get("requestShape") == "background",
                "model": meta.get("model") or meta.get("pickedEffortModel") or "",
                "startedAt": _first_timestamp(log_path),
                "lastActivityAt": info["lastActivityAt"],
                "activity": info["activity"],
            }
        )
    result.sort(key=lambda a: a["startedAt"] or 0)
    return result


def _session_status(raw: dict) -> str:
    status = str(raw.get("status") or "").lower()
    state = str(raw.get("state") or "").lower()
    if state in ("done", "completed", "finished"):
        return "done"
    if state in ("failed", "error", "stopped", "killed"):
        return "interrupted"
    if status == "busy":
        return "working"
    if status == "idle":
        return "idle"
    # Anything this code does not know (for example a session blocked on the
    # user) is surfaced as needing attention, with the raw value shown.
    return "attention"


def _office_names(cwds: list[str]) -> dict[str, str]:
    """Short office names: the directory name, with its parent when ambiguous."""
    names = {}
    by_base: dict[str, list[str]] = {}
    for cwd in cwds:
        by_base.setdefault(os.path.basename(cwd.rstrip("/")) or cwd, []).append(cwd)
    for base, group in by_base.items():
        for cwd in group:
            if len(group) == 1:
                names[cwd] = base
            else:
                parent = os.path.basename(os.path.dirname(cwd.rstrip("/")))
                names[cwd] = f"{parent}/{base}" if parent else base
    return names


def collect() -> dict:
    """Build the full dashboard state."""
    now = time.time()
    raw_sessions = list_sessions()

    sessions = []
    for raw in raw_sessions:
        session_id = str(raw.get("sessionId") or "")
        status = _session_status(raw)
        transcript = _find_transcript(session_id) if session_id else None
        info = _read_transcript(transcript) if transcript else {"activity": None, "lastActivityAt": None}
        alive = status not in ("done", "interrupted")
        sessions.append(
            {
                "sessionId": session_id,
                "jobId": raw.get("id") or "",
                "name": raw.get("name") or session_id[:8],
                "cwd": raw.get("cwd") or "",
                "kind": raw.get("kind") or "interactive",
                "status": status,
                "rawStatus": raw.get("status") or "",
                "rawState": raw.get("state") or "",
                "pid": raw.get("pid"),
                "startedAt": _to_ms(raw.get("startedAt")),
                "lastActivityAt": info["lastActivityAt"],
                "activity": info["activity"],
                "subagents": _subagents(transcript, session_id, alive, now),
            }
        )

    names = _office_names(sorted({s["cwd"] for s in sessions}))
    offices: dict[str, dict] = {}
    for s in sessions:
        office = offices.setdefault(s["cwd"], {"cwd": s["cwd"], "name": names[s["cwd"]], "sessions": []})
        office["sessions"].append(s)

    rank = {"attention": 0, "working": 1, "idle": 2, "interrupted": 3, "done": 4}
    for office in offices.values():
        office["sessions"].sort(key=lambda s: (rank.get(s["status"], 9), -(s["startedAt"] or 0)))
    ordered = sorted(
        offices.values(),
        key=lambda o: (min(rank.get(s["status"], 9) for s in o["sessions"]), o["name"].lower()),
    )
    return {"generatedAt": int(now * 1000), "offices": ordered}


PROGRESS_TAIL_BYTES = (512 * 1024, 4 * 1024 * 1024)
TEXT_MAX = 300


def _clip_text(text, limit=TEXT_MAX) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _events(path: str, main: bool, nbytes: int) -> tuple[list[dict], int | None]:
    """What a transcript's tail records, oldest first, and its last timestamp."""
    entries = list(_tail_entries(path, nbytes))
    entries.reverse()
    events: list[dict] = []
    by_tool_id: dict[str, dict] = {}
    last_ts = None
    for entry in entries:
        kind = entry.get("type")
        message = entry.get("message")
        if kind not in ("assistant", "user") or not isinstance(message, dict):
            continue
        if main and entry.get("isSidechain"):
            continue  # a subagent's lines, not this session's own
        ts = _to_ms(entry.get("timestamp"))
        if ts:
            last_ts = ts
        content = message.get("content")
        blocks = content if isinstance(content, list) else []
        if kind == "assistant":
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and str(block.get("text") or "").strip():
                    events.append({"type": "text", "at": ts, "text": _clip_text(block.get("text"))})
                elif block.get("type") == "tool_use":
                    name = str(block.get("name") or "")
                    event = {
                        "type": "tool",
                        "at": ts,
                        "tool": name,
                        "hint": _tool_hint(name, block.get("input")),
                        "doneAt": None,
                        "failed": False,
                    }
                    events.append(event)
                    by_tool_id[str(block.get("id") or "")] = event
            continue
        results = [b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_result"]
        for block in results:
            event = by_tool_id.get(str(block.get("tool_use_id") or ""))
            if event is not None:
                event["doneAt"] = ts
                event["failed"] = bool(block.get("is_error"))
        if not results and not entry.get("isMeta"):
            events.append({"type": "prompt", "at": ts})
    return events, last_ts


def progress(session_id: str, agent_id: str | None = None, steps: int = 5) -> dict:
    """The last few recorded steps of a session or one of its subagents.

    Read from the transcript only: the agent is not contacted, so this also
    works when it is stuck in a call that does not return.
    """
    transcript = _find_transcript(session_id)
    if not transcript:
        raise LookupError("找不到这个 session 的记录文件")
    if agent_id:
        path = os.path.join(os.path.dirname(transcript), session_id, "subagents", f"agent-{agent_id}.jsonl")
        if not os.path.isfile(path):
            raise LookupError("找不到这个子代理的记录文件")
    else:
        path = transcript

    events: list[dict] = []
    last_ts = None
    size = os.path.getsize(path)
    for nbytes in PROGRESS_TAIL_BYTES:
        events, last_ts = _events(path, agent_id is None, nbytes)
        if len(events) >= steps or size <= nbytes:
            break

    now = int(time.time() * 1000)
    last_at = last_ts or int(os.path.getmtime(path) * 1000)
    # A tool call is still running when it is in the last assistant turn and
    # has no result yet.
    pending = None
    for event in reversed(events):
        if event["type"] != "tool":
            break
        if event["doneAt"] is None:
            pending = event
    last_text = next((e["text"] for e in reversed(events) if e["type"] == "text"), "")
    return {
        "generatedAt": now,
        "steps": events[-steps:],
        "pending": pending,
        "lastActivityAt": last_at,
        "quietForMs": max(0, now - last_at),
        "lastText": last_text,
    }


if __name__ == "__main__":
    print(json.dumps(collect(), ensure_ascii=False, indent=2))
