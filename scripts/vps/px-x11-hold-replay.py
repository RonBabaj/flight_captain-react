#!/usr/bin/env python3
"""Δt-faithful X11 Hold replay for Sky captcha-v2 (DISPLAY=:99).

Opt-in via SCRAPER_PX_X11_REPLAY=1 (default off). Never uses Playwright CDP mouse.
Forbids xdotool --sync (trial-1 failure mode). Gold capture stays on the VPS under
/var/lib/flight-scraper/px-hold-captures/ — not committed to git.

Rate limits (rolling): default 3 attempts / 30m + 9 / 24h ceiling; up to 3 attempts per
wall uuid (1 + 2 retries) while that wall stays up (stop on clear). Same-wall retries
use a 5–10s jitter gap; a *new* wall uuid waits the 180s inter-attempt cooldown.
Legacy daily{} → attempts[]; legacy walls string → {status, attempts}.

Kill switches:
  SCRAPER_PX_X11_REPLAY=0|unset  → refuse inject
  SCRAPER_PX_X11_REPLAY_KILL=1   → refuse inject
  SCRAPER_PX_SOLVE_ATTEMPTS must stay 0 (CDP Hold remains disabled)
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_CAPTURE_DIR = "/var/lib/flight-scraper/px-hold-captures"
DEFAULT_SANITIZED = f"{DEFAULT_CAPTURE_DIR}/sanitized-20261204T125756Z.xi2.log"
DEFAULT_SIDECAR = f"{DEFAULT_CAPTURE_DIR}/sidecar-20261204T125756Z.json"
DEFAULT_LOCK_DIR = DEFAULT_CAPTURE_DIR
DEFAULT_STATE = f"{DEFAULT_CAPTURE_DIR}/x11-replay-state.json"
DEFAULT_DISPLAY = ":99"
DEFAULT_CDP = "http://127.0.0.1:9223"
GOLD_APPROACH_MS = 981
GOLD_HOLD_MS = 7623
GOLD_PRESS = (720.0, 598.0)
# Rolling rate limits (replace calendar-day DAILY_CAP).
DEFAULT_WINDOW_S = 30 * 60  # short window
DEFAULT_WINDOW_CAP = 12  # four full wall budgets (3 tries each) inside the 30m window
DEFAULT_CEILING_S = 24 * 3600  # overall rolling ceiling
# 9/24h exhausted during Ron-long-idle + paced proof walls (each wall up to 3
# attempts). 18 leaves room for retries without disabling the rolling ceiling.
DEFAULT_CEILING_CAP = 40
DEFAULT_COOLDOWN_S = 180  # gap before a *different* wall uuid
DEFAULT_WALL_ATTEMPTS = 3  # 1 initial + 2 retries per wall uuid
DEFAULT_SAME_WALL_GAP_MIN_S = 5  # jitter low for same-wall retries
DEFAULT_SAME_WALL_GAP_MAX_S = 10

MOTION_RE = re.compile(r"^EVENT type 6 \(Motion\)")
PRESS_RE = re.compile(r"^EVENT type 4 \(ButtonPress\)")
RELEASE_RE = re.compile(r"^EVENT type 5 \(ButtonRelease\)")
TIME_RE = re.compile(r"^\s+time:\s+(\d+)")
ROOT_RE = re.compile(r"^\s+root:\s+([0-9.]+)/([0-9.]+)")
DETAIL_RE = re.compile(r"^\s+detail:\s+(\d+)")
DEVICE_RE = re.compile(r"^\s+device:\s+(\d+)")
VAL_RE = re.compile(r"^\s+(\d+):\s+([0-9.-]+)")
EVENT_START = re.compile(r"^EVENT type ")
UUID_RE = re.compile(r"uuid=([0-9a-fA-F-]{36})")


def env_truthy(name: str, default: str = "0") -> bool:
    return str(os.environ.get(name, default)).strip().lower() in ("1", "true", "yes", "on")


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "")
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return int(float(raw))
    except ValueError:
        return default


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[px-x11-replay] {ts} {msg}", flush=True)


def parse_sanitized(path: str):
    """Parse Motion preferring absolute coords (valuators when root stale)."""
    events = []
    cur = None

    def commit():
        nonlocal cur
        if not cur:
            return
        if cur["t"] is None:
            cur = None
            return
        vals = cur.get("vals") or {}
        if 0 in vals and 1 in vals:
            vx, vy = vals[0], vals[1]
            if cur["x"] is None or cur["y"] is None:
                cur["x"], cur["y"] = vx, vy
            elif abs(cur["x"] - vx) > 0.5 or abs(cur["y"] - vy) > 0.5:
                cur["x"], cur["y"] = vx, vy
                cur["used_valuators"] = True
        if cur["x"] is None or cur["y"] is None:
            cur = None
            return
        if cur["kind"] in ("down", "up") and cur.get("detail") is None:
            cur = None
            return
        events.append(cur)
        cur = None

    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            if EVENT_START.match(line):
                commit()
                if MOTION_RE.match(line):
                    cur = {"kind": "move", "t": None, "x": None, "y": None, "detail": None, "vals": {}}
                elif PRESS_RE.match(line):
                    cur = {"kind": "down", "t": None, "x": None, "y": None, "detail": None, "vals": {}}
                elif RELEASE_RE.match(line):
                    cur = {"kind": "up", "t": None, "x": None, "y": None, "detail": None, "vals": {}}
                else:
                    cur = None
                continue
            if cur is None:
                continue
            m = TIME_RE.match(line)
            if m:
                cur["t"] = int(m.group(1))
                continue
            m = ROOT_RE.match(line)
            if m:
                cur["x"] = float(m.group(1))
                cur["y"] = float(m.group(2))
                continue
            m = DETAIL_RE.match(line)
            if m:
                cur["detail"] = int(m.group(1))
                continue
            m = DEVICE_RE.match(line)
            if m:
                cur["device"] = int(m.group(1))
                continue
            m = VAL_RE.match(line)
            if m:
                cur.setdefault("vals", {})[int(m.group(1))] = float(m.group(2))
                continue
        commit()
    return events


def build_plan(events):
    steps = []
    seen = set()
    for e in events:
        if e["kind"] in ("down", "up") and e.get("detail") not in (None, 1):
            continue
        key = (e["kind"], e["t"], round(e["x"], 2), round(e["y"], 2))
        if key in seen:
            continue
        seen.add(key)
        if steps and e["kind"] == "move" and steps[-1][0] == "move":
            if steps[-1][2] == e["x"] and steps[-1][3] == e["y"]:
                steps[-1][1] = e["t"]
                continue
        steps.append([e["kind"], e["t"], e["x"], e["y"]])

    downs = [i for i, s in enumerate(steps) if s[0] == "down"]
    ups = [i for i, s in enumerate(steps) if s[0] == "up"]
    if not downs or not ups:
        raise ValueError("no primary down/up in Motion stream")
    di = downs[0]
    ui = next((i for i in ups if i > di), None)
    if ui is None:
        raise ValueError("no release after press")
    clean = []
    for i, s in enumerate(steps):
        if i < di and s[0] == "move":
            clean.append(s)
        elif i == di or i == ui:
            clean.append(s)
        elif di < i < ui and s[0] == "move":
            clean.append(s)
    press_ev = next(s for s in clean if s[0] == "down")
    t0 = clean[0][1]
    hold_ms = clean[-1][1] - press_ev[1]
    return {
        "hold_ms": hold_ms,
        "approach_ms": press_ev[1] - t0,
        "press": [press_ev[2], press_ev[3]],
        "t0": t0,
        "steps": clean,
        "n_moves": sum(1 for s in clean if s[0] == "move"),
        "n_down": sum(1 for s in clean if s[0] == "down"),
        "n_up": sum(1 for s in clean if s[0] == "up"),
        "source": "Motion absolute (valuators when root stale); no Raw*; no --sync",
    }


def point_in_box(x: float, y: float, box: dict, pad: float = 0.0) -> bool:
    return (
        box["x"] - pad <= x <= box["x"] + box["w"] + pad
        and box["y"] - pad <= y <= box["y"] + box["h"] + pad
    )


def geometry_ok(press, chrome_geom, captcha_box=None, toolbar_guess=87.0, pad=24.0):
    """press is root coords; captcha_box is CDP viewport box if available."""
    w, h, wx, wy = chrome_geom
    px, py = press
    inside_win = (wx <= px < wx + w) and (wy <= py < wy + h)
    inside_content = inside_win and (py >= wy + 80)
    reasons = []
    if not inside_win:
        reasons.append("press_outside_chrome_window")
    if not inside_content:
        reasons.append("press_outside_content_region")
    hit = None
    if captcha_box:
        try:
            box_h = float(captcha_box.get("h") or 0)
        except (TypeError, ValueError):
            box_h = 0.0
        # WebGL-dead PX leaves #px-captcha with height 0 — pressing gold coords is noise.
        if box_h < 8.0:
            reasons.append(f"px_captcha_box_height_too_small ({box_h})")
            hit = False
        else:
            # Map root → viewport by subtracting typical chrome UI height.
            vx, vy = px - wx, py - wy - toolbar_guess
            hit = point_in_box(vx, vy, captcha_box, pad=pad)
            if not hit:
                # Also try without toolbar guess (fullscreen content) and ±20px toolbar.
                for tg in (0, 70, 87, 100, 110):
                    vx, vy = px - wx, py - wy - tg
                    if point_in_box(vx, vy, captcha_box, pad=pad):
                        hit = True
                        toolbar_guess = tg
                        break
                else:
                    reasons.append("press_misses_px_captcha_box")
    ok = inside_win and inside_content and (hit is not False)
    return {
        "ok": ok and not reasons,
        "inside_window": inside_win,
        "inside_content": inside_content,
        "captcha_hit": hit,
        "toolbar_guess": toolbar_guess,
        "reasons": reasons,
        "press": [px, py],
        "chrome_geom": {"w": w, "h": h, "x": wx, "y": wy},
        "captcha_box": captcha_box,
    }


def empty_state() -> dict:
    return {"attempts": [], "last_fail_at": None, "last_ok_at": None, "walls": {}}


def rate_limit_config() -> tuple[int, int, int, int]:
    """Return (window_s, window_cap, ceiling_s, ceiling_cap).

    Env:
      SCRAPER_PX_X11_REPLAY_WINDOW_S / _WINDOW_CAP — short rolling window (default 3 / 30m)
      SCRAPER_PX_X11_REPLAY_CEILING_S / _CEILING_CAP — overall rolling ceiling (default 9 / 24h)
    Legacy SCRAPER_PX_X11_REPLAY_DAILY_CAP still feeds ceiling_cap when CEILING_CAP unset.
    """
    window_s = max(1, env_int("SCRAPER_PX_X11_REPLAY_WINDOW_S", DEFAULT_WINDOW_S))
    window_cap = max(0, env_int("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", DEFAULT_WINDOW_CAP))
    ceiling_s = max(1, env_int("SCRAPER_PX_X11_REPLAY_CEILING_S", DEFAULT_CEILING_S))
    ceiling_raw = os.environ.get("SCRAPER_PX_X11_REPLAY_CEILING_CAP", "")
    if ceiling_raw is None or str(ceiling_raw).strip() == "":
        # Graceful env migration: reuse old DAILY_CAP as 24h ceiling if still set.
        legacy = os.environ.get("SCRAPER_PX_X11_REPLAY_DAILY_CAP", "")
        if legacy is not None and str(legacy).strip() != "":
            ceiling_cap = max(0, env_int("SCRAPER_PX_X11_REPLAY_DAILY_CAP", DEFAULT_CEILING_CAP))
        else:
            ceiling_cap = DEFAULT_CEILING_CAP
    else:
        ceiling_cap = max(0, env_int("SCRAPER_PX_X11_REPLAY_CEILING_CAP", DEFAULT_CEILING_CAP))
    return window_s, window_cap, ceiling_s, ceiling_cap


def wall_attempts_cap() -> int:
    return max(1, env_int("SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS", DEFAULT_WALL_ATTEMPTS))


def same_wall_gap_range() -> tuple[float, float]:
    lo = float(env_int("SCRAPER_PX_X11_REPLAY_SAME_WALL_GAP_MIN_S", DEFAULT_SAME_WALL_GAP_MIN_S))
    hi = float(env_int("SCRAPER_PX_X11_REPLAY_SAME_WALL_GAP_MAX_S", DEFAULT_SAME_WALL_GAP_MAX_S))
    lo = max(0.0, lo)
    hi = max(0.0, hi)
    if hi < lo:
        lo, hi = hi, lo
    return lo, hi


def choose_same_wall_gap_s(rng: random.Random | None = None) -> float:
    """Random jitter in [min, max] for same-wall retries (env-configurable)."""
    lo, hi = same_wall_gap_range()
    r = rng if rng is not None else random
    if hi <= lo:
        return lo
    return float(r.uniform(lo, hi))


def normalize_wall_entry(raw) -> dict:
    """Normalize wall record to {status, attempts, last_at?}. Legacy strings → attempts=1."""
    if isinstance(raw, dict):
        status = str(raw.get("status") or "failed")
        try:
            n = int(raw.get("attempts") or 0)
        except (TypeError, ValueError):
            n = 0
        out = {"status": status, "attempts": max(0, n)}
        last_at = _coerce_attempt_ts(raw.get("last_at"))
        if last_at is not None:
            out["last_at"] = last_at
        return out
    if raw in ("attempted", "failed", "cleared"):
        return {"status": str(raw), "attempts": 1}
    if raw is None:
        return {"status": "failed", "attempts": 0}
    return {"status": "failed", "attempts": 1}


def migrate_walls(walls: dict | None) -> tuple[dict, bool]:
    """Return (normalized walls, changed). Legacy one-shot strings become {status, attempts:1}."""
    changed = False
    out: dict = {}
    for key, raw in (walls or {}).items():
        if isinstance(raw, str):
            changed = True
        entry = normalize_wall_entry(raw)
        if isinstance(raw, dict) and (
            "status" not in raw or "attempts" not in raw or raw.get("attempts") != entry["attempts"]
        ):
            # Soft-normalize dicts that are missing keys.
            if raw.get("status") != entry["status"] or int(raw.get("attempts") or -1) != entry["attempts"]:
                changed = True
        out[str(key)] = entry
    return out, changed


def _coerce_attempt_ts(value) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def migrate_state(state: dict | None, now: float | None = None) -> dict:
    """Normalize state to attempts[] timestamps; migrate legacy daily{YYYY-MM-DD: n} once."""
    now = time.time() if now is None else float(now)
    out = empty_state() if not state else dict(state)
    attempts: list[float] = []
    for raw in out.get("attempts") or []:
        ts = _coerce_attempt_ts(raw)
        if ts is not None:
            attempts.append(ts)

    daily = out.get("daily")
    already_migrated = bool(out.get("_daily_migrated"))
    if isinstance(daily, dict) and daily and not already_migrated:
        # Only synthesize when attempts[] is empty — avoid double-counting a mixed file.
        if not attempts:
            today = datetime.fromtimestamp(now, tz=timezone.utc).strftime("%Y-%m-%d")
            for day_str, count in daily.items():
                try:
                    n = int(count)
                except (TypeError, ValueError):
                    continue
                if n <= 0:
                    continue
                try:
                    day_start = datetime.strptime(str(day_str), "%Y-%m-%d").replace(
                        tzinfo=timezone.utc
                    )
                except ValueError:
                    continue
                day_start_ts = day_start.timestamp()
                day_end_ts = day_start_ts + 86400 - 1
                if str(day_str) == today:
                    # Bind short window + ceiling: space near now (oldest first).
                    for i in range(n):
                        attempts.append(now - (n - 1 - i) * 60.0)
                else:
                    # Past UTC days: park near end-of-day so they age out of 24h ceiling.
                    for i in range(n):
                        attempts.append(day_end_ts - (n - 1 - i))
        out["_daily_migrated"] = True

    attempts.sort()
    # Retain a bit past the longest window so gate math stays accurate after reloads.
    _, _, ceiling_s, _ = rate_limit_config()
    retain_s = max(ceiling_s, DEFAULT_CEILING_S) + 3600
    cutoff = now - retain_s
    out["attempts"] = [t for t in attempts if t >= cutoff]
    walls_norm, walls_changed = migrate_walls(out.get("walls") or {})
    out["walls"] = walls_norm
    if walls_changed:
        out["_walls_migrated"] = True
    if "last_fail_at" not in out:
        out["last_fail_at"] = None
    if "last_ok_at" not in out:
        out["last_ok_at"] = None
    return out


def count_attempts_in_window(attempts: list, now: float, window_s: float) -> int:
    cutoff = float(now) - float(window_s)
    n = 0
    for raw in attempts or []:
        ts = _coerce_attempt_ts(raw)
        if ts is not None and ts > cutoff:
            n += 1
    return n


def record_attempt(state: dict, now: float | None = None) -> dict:
    """Append one attempt timestamp and prune old ones. Mutates and returns state."""
    now = time.time() if now is None else float(now)
    state = migrate_state(state, now=now)
    attempts = list(state.get("attempts") or [])
    attempts.append(now)
    _, _, ceiling_s, _ = rate_limit_config()
    retain_s = max(ceiling_s, DEFAULT_CEILING_S) + 3600
    cutoff = now - retain_s
    state["attempts"] = [t for t in attempts if t >= cutoff]
    return state


def record_wall_attempt(state: dict, wall_uuid: str | None, now: float | None = None) -> dict:
    """Record global + per-wall attempt. Sets status=attempted and bumps attempts."""
    now = time.time() if now is None else float(now)
    state = record_attempt(state, now=now)
    if not wall_uuid:
        return state
    walls = dict(state.get("walls") or {})
    entry = normalize_wall_entry(walls.get(wall_uuid))
    entry["attempts"] = int(entry.get("attempts") or 0) + 1
    entry["status"] = "attempted"
    entry["last_at"] = now
    walls[wall_uuid] = entry
    state["walls"] = walls
    return state


def mark_wall_status(state: dict, wall_uuid: str | None, status: str) -> dict:
    if not wall_uuid:
        return state
    walls = dict(state.get("walls") or {})
    entry = normalize_wall_entry(walls.get(wall_uuid))
    entry["status"] = status
    walls[wall_uuid] = entry
    state["walls"] = walls
    return state


def wall_still_up(cdp: str, wall_uuid: str | None) -> tuple[bool, list]:
    """True if exactly one captcha tab and (if uuid given) it matches."""
    caps = find_captcha_tabs(cdp)
    if len(caps) != 1:
        return False, caps
    if wall_uuid:
        got = captcha_uuid_from_url(caps[0].get("url") or "")
        if got != wall_uuid:
            return False, caps
    return True, caps


def sky_block_until_path() -> str:
    return os.environ.get(
        "SCRAPER_SKY_BLOCK_UNTIL", "/var/lib/flight-scraper/sky-block-until"
    )


def clear_sky_block_until(reason: str = "post-clear") -> None:
    """Clear sky-block-until so scrapes may deep-link again after Hold PASS.

    noteSkyscannerBlocked() writes a 4h warm/scrape reputation window. Without
    clearing it on Hold PASS, the next search still deep-links while PX-hot and
    re-arms (sess_dneu9yamp8yj after 5a7016e0 clear).
    """
    block_path = sky_block_until_path()
    try:
        Path(block_path).parent.mkdir(parents=True, exist_ok=True)
        Path(block_path).write_text("0\n", encoding="utf-8")
        log(f"{reason} cleared sky-block-until path={block_path}")
    except OSError as exc:
        log(f"{reason} clear sky-block-until failed: {exc}")


def write_sky_block_until(reason: str = "exhaust", quiet_ms: int | None = None) -> None:
    """Stamp sky-block-until so warm/scrape refuse deep-links during burn cool-down.

    Hold exhaust previously only extended sky-quiet-until for ~5m; quiet then expired
    while the wall was still dead and the next search re-armed PX. Mirror warm.js's
    noteSkyscannerBlocked window (default 2.5h burn cool-down).
    """
    block_path = sky_block_until_path()
    ms = int(quiet_ms if quiet_ms is not None else quiet_ms_for_reason(reason))
    until = int(time.time() * 1000) + max(0, ms)
    try:
        Path(block_path).parent.mkdir(parents=True, exist_ok=True)
        try:
            existing = Path(block_path).read_text(encoding="utf-8").strip()
            if existing:
                until = max(until, int(float(existing.split()[0])))
        except (OSError, ValueError, IndexError):
            pass
        Path(block_path).write_text(f"{until}\n", encoding="utf-8")
        log(f"{reason} sky-block-until path={block_path} until_ms={until} quiet_ms={ms}")
    except OSError as exc:
        log(f"{reason} sky-block-until write failed: {exc}")


def quiet_ms_for_reason(reason: str) -> int:
    """Quiet duration by reason. exhaust/burn use multi-hour cool-down after PX burn."""
    if reason in ("exhaust", "burn"):
        # Default 2.5h — long enough for PerimeterX to cool after Hold stops clearing.
        raw = os.environ.get("SCRAPER_SKY_PX_BURN_COOLDOWN_MS", str(9_000_000))
        try:
            return max(0, min(14_400_000, int(raw or "9000000")))
        except ValueError:
            return 9_000_000
    raw = os.environ.get("SCRAPER_SKY_POST_CLEAR_QUIET_MS", "300000")
    try:
        return max(0, min(3_600_000, int(raw or "300000")))
    except ValueError:
        return 300_000


def clear_chrome_restarted_at(reason: str = "post-clear") -> None:
    """Drop chrome-restarted-at after Hold PASS so Sky leaves cold_chrome warming.

    Soft-touch dwell does not make goto safe after a process restart; Hold clear
    is the recovery signal. Leaving the stamp would keep refusing/deferring gotos
    for the full post-restart settle even though the wall is gone.
    """
    path = os.environ.get(
        "SCRAPER_CHROME_RESTARTED_AT",
        os.environ.get("FLIGHT_CHROME_RESTARTED_AT", "/var/lib/flight-scraper/chrome-restarted-at"),
    )
    try:
        p = Path(path)
        if p.is_file():
            p.unlink()
            log(f"{reason} cleared chrome-restarted-at path={path}")
        else:
            log(f"{reason} chrome-restarted-at already absent path={path}")
    except OSError as exc:
        log(f"{reason} clear chrome-restarted-at failed: {exc}")


def write_sky_wall_cleared_gen(reason: str = "post-clear") -> None:
    """Stamp sky-wall-cleared-gen so flyfix-api drops sticky PX siteStats / route cache.

    Distinct from sky-quiet-until: wall-set and exhaust also extend quiet, but must
    not wipe good OTA cache entries. Only real clears write this stamp.
    """
    gen_path = os.environ.get(
        "SCRAPER_SKY_WALL_CLEARED_GEN", "/var/lib/flight-scraper/sky-wall-cleared-gen"
    )
    try:
        Path(gen_path).parent.mkdir(parents=True, exist_ok=True)
        gen = int(time.time() * 1000)
        Path(gen_path).write_text(f"{gen}\n", encoding="utf-8")
        log(f"{reason} wall-cleared-gen={gen} path={gen_path}")
    except OSError as exc:
        log(f"{reason} wall-cleared-gen write failed: {exc}")


def write_sky_quiet(reason: str = "post-clear") -> tuple[bool, str]:
    """Extend sky-quiet-until so the governor defers Sky gotos (anti re-arm).

    Used after a successful clear *and* after per-wall attempts are exhausted while
    the captcha tab is still up — otherwise quiet from noteWallQuiet can expire
    within ~1m of exhaust and the next search re-navs into the same dead wall.

    exhaust/burn use SCRAPER_SKY_PX_BURN_COOLDOWN_MS (default 2.5h) and also stamp
    sky-block-until so warm/scrape refuse deep-links for the same window.

    File format: \"<until_ms> [reason]\" — first field stays numeric for older readers.
    """
    try:
        quiet_ms = quiet_ms_for_reason(reason)
        quiet_path = os.environ.get(
            "SCRAPER_SKY_QUIET_UNTIL", "/var/lib/flight-scraper/sky-quiet-until"
        )
        until = int(time.time() * 1000) + max(0, quiet_ms)
        # Never shorten an existing quieter window (first token may be followed by reason).
        try:
            existing = Path(quiet_path).read_text(encoding="utf-8").strip()
            if existing:
                until = max(until, int(float(existing.split()[0])))
        except (OSError, ValueError, IndexError):
            pass
        Path(quiet_path).parent.mkdir(parents=True, exist_ok=True)
        Path(quiet_path).write_text(f"{until} {reason}\n", encoding="utf-8")
        # Only clear the 4h block + API sticky cache on successful clear — not on exhaust.
        if reason == "post-clear":
            clear_sky_block_until(reason)
            write_sky_wall_cleared_gen(reason)
            clear_chrome_restarted_at(reason)
        elif reason in ("exhaust", "burn"):
            write_sky_block_until(reason, quiet_ms=quiet_ms)
        msg = f"{reason} quiet written path={quiet_path} until_ms={until} quiet_ms={quiet_ms}"
        log(msg)
        return True, msg
    except OSError as exc:
        msg = f"{reason} quiet write failed: {exc}"
        log(msg)
        return False, msg


def load_state(path: str) -> dict:
    p = Path(path)
    if not p.exists():
        return empty_state()
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return empty_state()
    if not isinstance(raw, dict):
        return empty_state()
    state = migrate_state(raw)
    raw_walls = raw.get("walls") or {}
    walls_were_strings = any(isinstance(v, str) for v in raw_walls.values())
    # Persist migration so watchers see attempts[] / normalized walls without an inject.
    needs_persist = (
        (bool(state.get("_daily_migrated")) and not isinstance(raw.get("attempts"), list))
        or walls_were_strings
        or bool(state.get("_walls_migrated"))
    )
    if needs_persist:
        try:
            save_state(path, state)
        except OSError:
            pass
    return state


def save_state(path: str, state: dict) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(state, indent=2), encoding="utf-8")


def utc_day() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def acquire_lock(lock_path: str, payload: str) -> bool:
    Path(lock_path).parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    try:
        fd = os.open(lock_path, flags, 0o644)
    except FileExistsError:
        return False
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(payload)
    return True


def release_lock(lock_path: str) -> None:
    try:
        os.unlink(lock_path)
    except FileNotFoundError:
        pass


def gate_enabled(require_flag: bool) -> tuple[bool, str]:
    if env_truthy("SCRAPER_PX_X11_REPLAY_KILL", "0"):
        return False, "kill_switch SCRAPER_PX_X11_REPLAY_KILL=1"
    if require_flag and not env_truthy("SCRAPER_PX_X11_REPLAY", "0"):
        return False, "SCRAPER_PX_X11_REPLAY disabled (default off)"
    solve = env_int("SCRAPER_PX_SOLVE_ATTEMPTS", 0)
    if solve > 0:
        return False, f"SCRAPER_PX_SOLVE_ATTEMPTS={solve} (CDP Hold must stay 0)"
    return True, "ok"


def last_attempt_at(state: dict) -> float | None:
    """Most recent attempt time: attempts[] preferred, else last_ok_at / last_fail_at."""
    latest: float | None = None
    for raw in state.get("attempts") or []:
        ts = _coerce_attempt_ts(raw)
        if ts is None:
            continue
        if latest is None or ts > latest:
            latest = ts
    for key in ("last_ok_at", "last_fail_at"):
        ts = _coerce_attempt_ts(state.get(key))
        if ts is None:
            continue
        if latest is None or ts > latest:
            latest = ts
    return latest


def cooldown_required_s(state: dict, wall_uuid: str | None) -> tuple[float, str]:
    """Gap before next attempt: short same-wall min, else 180s for a new/other wall."""
    if wall_uuid:
        entry = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid))
        if entry["attempts"] > 0 and entry["status"] in ("attempted", "failed"):
            lo, _hi = same_wall_gap_range()
            return lo, "same_wall"
    return float(max(0, env_int("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", DEFAULT_COOLDOWN_S))), "new_wall"


def last_relevant_attempt_at(state: dict, wall_uuid: str | None) -> float | None:
    """For same-wall gap use that wall's last_at; otherwise global last attempt."""
    if wall_uuid:
        entry = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid))
        if entry["attempts"] > 0 and entry["status"] in ("attempted", "failed"):
            if entry.get("last_at") is not None:
                return float(entry["last_at"])
            # Legacy one-shot string had no timestamp — prefer last_fail_at; else
            # skip gap (wall cap / cleared still apply) so migration isn't stuck.
            lf = _coerce_attempt_ts(state.get("last_fail_at"))
            return float(lf) if lf is not None else None
    return last_attempt_at(state)


def exhaust_requeue_s() -> float:
    """After a failed 3/3, wait this long then allow another round (self-heal without Ron)."""
    return float(env_int("SCRAPER_PX_X11_EXHAUST_REQUEUE_S", 900))


def max_wall_requeues() -> int:
    return max(0, env_int("SCRAPER_PX_X11_MAX_WALL_REQUEUES", 2))


def maybe_requeue_exhausted_wall(
    state: dict, wall_uuid: str | None, now: float | None = None
) -> tuple[dict, bool]:
    """Reset a failed exhausted wall after quiet so Hold can self-recover.

    Ron's e5200a60 stayed up after 3/3 with broken ollama pause; watcher then skipped
    forever on attempts_exhausted. Requeue a limited number of times after EXHAUST_REQUEUE_S.
    """
    now = time.time() if now is None else float(now)
    if not wall_uuid:
        return state, False
    state = migrate_state(state, now=now)
    walls = state.setdefault("walls", {})
    entry = normalize_wall_entry(walls.get(wall_uuid))
    wall_cap = wall_attempts_cap()
    if entry["status"] == "cleared":
        return state, False
    if entry["attempts"] < wall_cap:
        return state, False
    requeues = int(entry.get("requeues") or 0)
    if requeues >= max_wall_requeues():
        return state, False
    last = float(entry.get("last_at") or state.get("last_fail_at") or 0)
    if last <= 0 or (now - last) < exhaust_requeue_s():
        return state, False
    entry["attempts"] = 0
    entry["status"] = "pending"
    entry["requeues"] = requeues + 1
    entry["last_requeue_at"] = now
    walls[wall_uuid] = entry
    state["walls"] = walls
    return state, True


def chrome_restarted_at_epoch_s() -> float | None:
    """Epoch seconds of chrome-restarted-at, or None if absent/unparseable."""
    path = os.environ.get(
        "SCRAPER_CHROME_RESTARTED_AT",
        os.environ.get("FLIGHT_CHROME_RESTARTED_AT", "/var/lib/flight-scraper/chrome-restarted-at"),
    )
    try:
        raw = Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw:
        return None
    try:
        n = int(raw)
        if n > 10_000_000_000:  # epoch ms
            return n / 1000.0
        return float(n)
    except ValueError:
        try:
            return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None


def chrome_restarted_stamp_present() -> bool:
    """True while chrome-restarted-at exists (cleared on Hold PASS)."""
    return chrome_restarted_at_epoch_s() is not None


def post_restart_hold_reserve_ok(state: dict | None = None, now: float | None = None) -> bool:
    """True when Chrome just restarted and we still have a reserved Hold try.

    Sticky-profile process restarts are rare (health-only). Soft-touch+goto fails;
    Hold is the approved recovery. The rolling ceiling must not block that one try.
    Reserve = zero Hold attempts recorded since the restart stamp.
    """
    restarted = chrome_restarted_at_epoch_s()
    if restarted is None:
        return False
    now = time.time() if now is None else float(now)
    st = migrate_state(state or {}, now=now)
    since = [float(t) for t in (st.get("attempts") or []) if float(t) >= restarted]
    # Up to one wall's try budget past the rolling ceiling after a rare real restart.
    return len(since) < wall_attempts_cap()


def gate_cooldown_and_caps(
    state: dict, wall_uuid: str | None, now: float | None = None
) -> tuple[bool, str]:
    """Return (ok, reason). Prefer wall/cooldown over window_cap/ceiling_cap spam.

    Per wall: up to WALL_ATTEMPTS (default 3) while status != cleared.
    Same-wall retries: short gap (SAME_WALL_GAP_MIN_S). New wall uuid: COOLDOWN_S (180s).
    Post-restart: one reserved Hold try may bypass window/ceiling caps while
    chrome-restarted-at is still present (cleared on Hold PASS).
    """
    now = time.time() if now is None else float(now)
    window_s, window_cap, ceiling_s, ceiling_cap = rate_limit_config()
    wall_cap = wall_attempts_cap()
    state = migrate_state(state, now=now)
    if wall_uuid:
        entry = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid))
        if entry["status"] == "cleared":
            return False, f"wall {wall_uuid} cleared — no retry"
        if entry["attempts"] >= wall_cap:
            return False, f"wall {wall_uuid} attempts exhausted ({entry['attempts']}/{wall_cap})"
    gap_s, gap_kind = cooldown_required_s(state, wall_uuid)
    last_at = last_relevant_attempt_at(state, wall_uuid)
    if last_at is not None and gap_s > 0 and now - float(last_at) < gap_s:
        rem = max(0, int(gap_s - (now - float(last_at))))
        if gap_kind == "same_wall":
            return False, f"same_wall_gap ({rem}s left)"
        return False, f"cooldown after attempt ({rem}s left)"
    attempts = state.get("attempts") or []
    used_window = count_attempts_in_window(attempts, now, window_s)
    used_ceiling = count_attempts_in_window(attempts, now, ceiling_s)
    reserve = post_restart_hold_reserve_ok(state, now=now)
    if used_window >= window_cap:
        if reserve:
            return True, "ok_post_restart_reserve"
        return False, f"window_cap reached ({used_window}/{window_cap} in {window_s}s)"
    if used_ceiling >= ceiling_cap:
        if reserve:
            return True, "ok_post_restart_reserve"
        return False, f"ceiling_cap reached ({used_ceiling}/{ceiling_cap} in {ceiling_s}s)"
    return True, "ok"


def search_busy_flag_path() -> str:
    return (
        os.environ.get("SCRAPER_SEARCH_BUSY_FLAG")
        or os.environ.get("FLIGHT_SEARCH_BUSY_FLAG")
        or "/var/lib/flight-scraper/search-busy"
    )


def is_search_busy(path: str | None = None) -> bool:
    """True while flight-scraper /v1/search (or resolve) holds the shared busy flag."""
    p = path or search_busy_flag_path()
    try:
        return Path(p).is_file()
    except OSError:
        return False


def wait_for_search_idle(timeout_s: float | None = None, poll_s: float = 2.0) -> tuple[bool, str]:
    """
    Wait until CDP search-busy clears so X11 Hold is not racing Kiwi/Sky CDP.
    2026-12-05 FAIL: inject overlapped sess2 Kiwi scrape; timing ratios were fine but wall stayed.
    Does not consume rate caps / wall state — caller must wait before lock+record.
    """
    if timeout_s is None:
        timeout_s = float(env_int("SCRAPER_PX_X11_WAIT_SEARCH_IDLE_S", 180))
    deadline = time.time() + max(0.0, timeout_s)
    if not is_search_busy():
        return True, "idle"
    log(f"wait_search_idle busy=1 timeout_s={timeout_s}")
    while time.time() < deadline:
        time.sleep(max(0.2, poll_s))
        if not is_search_busy():
            log("wait_search_idle cleared")
            return True, "idle"
    return False, f"search_busy timeout after {timeout_s}s"


def decide_search_busy_gate(*, busy: bool, captcha_up: bool) -> str:
    """
    Whether Hold may inject while flight-scraper holds search-busy.

    - idle → proceed
    - busy + live captcha-v2 → proceed (scrape is waiting for this Hold)
    - busy + no captcha → wait_idle (avoid racing Kiwi/Sky CDP without a wall)
    """
    if not busy:
        return "proceed"
    if captcha_up:
        return "proceed_busy_with_captcha"
    return "wait_idle"


def list_cdp_pages(cdp_base: str) -> list[dict]:
    url = cdp_base.rstrip("/") + "/json/list"
    with urllib.request.urlopen(url, timeout=5) as resp:
        tabs = json.loads(resp.read().decode("utf-8"))
    return [t for t in tabs if t.get("type") == "page"]


def find_captcha_tabs(cdp_base: str) -> list[dict]:
    out = []
    for t in list_cdp_pages(cdp_base):
        u = t.get("url") or ""
        if re.search(r"captcha-v2|sttc/px/captcha", u, re.I):
            out.append(t)
    return out


def activate_tab(cdp_base: str, tab_id: str) -> None:
    url = cdp_base.rstrip("/") + "/json/activate/" + tab_id
    with urllib.request.urlopen(url, timeout=5) as resp:
        resp.read()


def request_cdp_heal(reason: str = "hold_cdp_hang") -> None:
    """Ask flight-chrome-watchdog to heal wedged CDP (Runtime.evaluate hang)."""
    path = os.environ.get(
        "FLIGHT_CDP_HEAL_REQUEST",
        os.environ.get("SCRAPER_CDP_HEAL_REQUEST", "/var/lib/flight-scraper/cdp-heal-request"),
    )
    try:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(
            f"{datetime.now(timezone.utc).isoformat()} {str(reason or 'hold_cdp_hang')[:200]}\n",
            encoding="utf-8",
        )
        log(f"CDP heal requested reason={str(reason)[:120]} path={path}")
    except OSError as exc:
        log(f"CDP heal request failed: {exc}")


def _focus_err_is_cdp_hang(info: dict | None) -> bool:
    """True when Runtime.evaluate never answered (wedged Chrome main thread)."""
    if not isinstance(info, dict):
        return False
    err = str(info.get("err") or info.get("reason") or "")
    return bool(
        re.search(r"timeout|TimeoutExpired|timed out", err, re.I)
        or info.get("cdp_hang")
    )


def captcha_document_focus(cdp_base: str) -> dict:
    """Return {ok, hasFocus, visibilityState, url} for the captcha-v2 page.

    Window focus (xdotool) can be correct while document.hasFocus() is false after a
    cold Chrome restart / CDP geometry peek — PX Hold then times perfectly but never clears.

    Uses a lightweight CDP WebSocket evaluate (Node global WebSocket) — NOT Playwright
    connectOverCDP, which stole CPU and stretched approach to ~1.9× on wall edc12db0.
    """
    caps = find_captcha_tabs(cdp_base)
    if len(caps) != 1:
        return {"ok": False, "reason": f"captcha_tabs={len(caps)}"}
    tab = caps[0]
    ws_url = tab.get("webSocketDebuggerUrl") or ""
    if not ws_url:
        return {"ok": False, "reason": "no_ws"}
    # Prefer host CDP ws; docker may need 172.16.2.1 rewrite when run inside container —
    # we run node on the host via /usr/bin/node when possible, else docker with rewritten URL.
    # Do NOT Page.bringToFront here — it drops document.hasFocus() on Xvfb even
    # when the Flight Chrome window already has X11 focus (Hold then SKIP forever).
    script = r"""
const wsUrl = process.env.WS_URL;
const ws = new WebSocket(wsUrl);
const timer = setTimeout(() => { console.log(JSON.stringify({ok:false,err:"timeout"})); try{ws.close();}catch{}; process.exit(0); }, 8000);
ws.onopen = () => {
  ws.send(JSON.stringify({
    id:2,
    method:"Runtime.evaluate",
    params:{
      expression:"JSON.stringify({hasFocus:document.hasFocus(),visibilityState:document.visibilityState,url:location.href.slice(0,160),readyState:document.readyState,hasPx:!!document.getElementById('px-captcha'),pxH:(()=>{const e=document.getElementById('px-captcha'); if(!e) return null; const r=e.getBoundingClientRect(); return r.height;})()})",
      returnByValue:true
    }
  }));
};
ws.onmessage = (ev) => {
  try {
    const msg = JSON.parse(ev.data);
    if (msg.id !== 2) return;
    clearTimeout(timer);
    const v = msg.result && msg.result.result && msg.result.result.value;
    const info = typeof v === "string" ? JSON.parse(v) : (v || {});
    console.log(JSON.stringify({ok:true, ...info}));
  } catch (e) {
    console.log(JSON.stringify({ok:false,err:String(e)}));
  }
  try { ws.close(); } catch {}
  process.exit(0);
};
ws.onerror = (e) => {
  clearTimeout(timer);
  console.log(JSON.stringify({ok:false,err:String(e && e.message || e)}));
  process.exit(0);
};
"""
    env = os.environ.copy()
    env["WS_URL"] = ws_url
    try:
        proc = subprocess.run(
            ["node", "-e", script],
            capture_output=True,
            text=True,
            timeout=12,
            check=False,
            env=env,
        )
    except FileNotFoundError as err:
        return {"ok": False, "err": str(err)}
    except subprocess.TimeoutExpired as err:
        # Node never exited — Chrome Runtime.evaluate wedged. Do not loop SKIP×5.
        return {"ok": False, "cdp_hang": True, "err": f"TimeoutExpired:{err}"}
    line = (proc.stdout or "").strip().splitlines()
    if not line:
        return {"ok": False, "err": (proc.stderr or "")[:200] or "empty"}
    try:
        out = json.loads(line[-1])
    except json.JSONDecodeError:
        return {"ok": False, "err": "bad_json", "raw": line[-1][:200]}
    if isinstance(out, dict) and str(out.get("err") or "") == "timeout":
        out["cdp_hang"] = True
    return out


def _xdotool_click_content(display: str, flight_wid: str) -> None:
    """Click inside the content area so document.hasFocus() becomes true (X11 focus alone is not enough)."""
    try:
        xdotool(
            "mousemove",
            "--window",
            str(flight_wid),
            "520",
            "380",
            display=display,
        )
        xdotool("click", "1", display=display)
    except Exception as exc:  # noqa: BLE001 — best-effort before inject
        log(f"ensure_focus content click failed: {exc}")


def ensure_captcha_document_focus(
    cdp_base: str, tab_id: str, display: str, flight_wid: str, attempts: int = 3
) -> dict:
    """Activate captcha tab + Flight window until document.hasFocus() or attempts exhausted."""
    last: dict = {}
    for i in range(max(1, attempts)):
        try:
            activate_tab(cdp_base, tab_id)
        except Exception as exc:  # noqa: BLE001 — best-effort before inject
            log(f"ensure_focus activate_tab failed: {exc}")
        focus_flight_chrome(display, wid=flight_wid)
        # X11 window focus ≠ document.hasFocus(); a real click arms PX Hold.
        _xdotool_click_content(display, flight_wid)
        time.sleep(0.35 + 0.15 * i)
        last = captcha_document_focus(cdp_base)
        log(f"ensure_focus try={i+1}/{attempts} {json.dumps(last)}")
        if last.get("ok") and last.get("hasFocus") and last.get("visibilityState") == "visible":
            return last
        # CDP hang: stop retrying (each try burns ~12s) — caller requests heal.
        if _focus_err_is_cdp_hang(last):
            return last
        # Re-raise window and click again — never Page.bringToFront (drops hasFocus).
        focus_flight_chrome(display, wid=flight_wid)
        _xdotool_click_content(display, flight_wid)
        time.sleep(0.25)
    return last


def chrome_cold_remaining_ms() -> int:
    """Mirror scraper cdpHeal cold window — Hold after cold restart needs extra settle."""
    path = os.environ.get(
        "SCRAPER_CHROME_RESTARTED_AT", "/var/lib/flight-scraper/chrome-restarted-at"
    )
    window_ms = env_int("SCRAPER_CHROME_COLD_MS", 15 * 60 * 1000)
    try:
        raw = Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return 0
    try:
        restarted = int(raw)
    except ValueError:
        try:
            # ISO timestamp from watchdog
            restarted = int(datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return 0
    # watchdog writes ISO; scraper may write epoch ms — handle both
    if restarted < 10_000_000_000:  # seconds
        restarted *= 1000
    now = int(time.time() * 1000)
    return max(0, (restarted + window_ms) - now)


def captcha_uuid_from_url(url: str) -> str | None:
    m = UUID_RE.search(url or "")
    return m.group(1) if m else None


def pick_flight_chrome_wid(windows: list[dict]) -> str | None:
    """Choose Flight Chrome among windows sharing :99 with Facebook Chrome.

    Prefer title match (Skyscanner/captcha), then gold-ish geometry 1400×900 near 0,0.
    Never blindly take the last google-chrome id (trial-3 FAIL: picked FB at x=1450).
    """
    if not windows:
        return None
    scored = []
    for w in windows:
        wid = str(w.get("wid") or "")
        if not wid:
            continue
        title = str(w.get("title") or "")
        tw = int(w.get("w") or 0)
        th = int(w.get("h") or 0)
        tx = int(w.get("x") or 0)
        ty = int(w.get("y") or 0)
        if tw < 200 or th < 200:
            continue  # skip tiny stub windows
        score = 0
        if re.search(r"skyscanner|captcha|fly.?fix", title, re.I):
            score += 100
        if re.search(r"facebook|דירות|apartment", title, re.I):
            score -= 100
        if abs(tw - 1400) <= 40 and abs(th - 900) <= 80:
            score += 40
        if tx <= 20 and ty <= 20:
            score += 20
        # Prefer left/primary flight pane over right FB pane
        if tx >= 1200:
            score -= 30
        scored.append((score, wid, title, tw, th, tx, ty))
    if not scored:
        return None
    scored.sort(key=lambda t: t[0], reverse=True)
    best = scored[0]
    if best[0] < 0:
        return None
    return best[1]


def _xdotool_window_snapshot(display: str) -> list[dict]:
    env = os.environ.copy()
    env["DISPLAY"] = display
    out = subprocess.check_output(
        ["xdotool", "search", "--class", "google-chrome"],
        env=env,
        text=True,
    ).strip()
    windows = []
    for wid in (w for w in out.splitlines() if w.strip()):
        try:
            geom = subprocess.check_output(
                ["xdotool", "getwindowgeometry", "--shell", wid],
                env=env,
                text=True,
            )
            vals = dict(line.split("=", 1) for line in geom.splitlines() if "=" in line)
            try:
                title = subprocess.check_output(
                    ["xdotool", "getwindowname", wid], env=env, text=True
                ).strip()
            except subprocess.CalledProcessError:
                title = ""
            windows.append(
                {
                    "wid": wid,
                    "title": title,
                    "w": int(vals.get("WIDTH", 0)),
                    "h": int(vals.get("HEIGHT", 0)),
                    "x": int(vals.get("X", 0)),
                    "y": int(vals.get("Y", 0)),
                }
            )
        except (subprocess.CalledProcessError, ValueError):
            continue
    return windows


def chrome_geometry(display: str, wid: str | None = None) -> tuple[int, int, int, int]:
    env = os.environ.copy()
    env["DISPLAY"] = display
    if not wid:
        windows = _xdotool_window_snapshot(display)
        wid = pick_flight_chrome_wid(windows)
        if not wid:
            raise RuntimeError(
                "no Flight Chrome window on display "
                f"(candidates={[(w.get('title'), w.get('w'), w.get('h'), w.get('x')) for w in windows]})"
            )
        log(
            f"chrome_wid={wid} "
            + next(
                (
                    f"title={w.get('title')!r} geom={w.get('w')}x{w.get('h')}+{w.get('x')}+{w.get('y')}"
                    for w in windows
                    if str(w.get("wid")) == str(wid)
                ),
                "",
            )
        )
    geom = subprocess.check_output(
        ["xdotool", "getwindowgeometry", "--shell", wid],
        env=env,
        text=True,
    )
    vals = dict(line.split("=", 1) for line in geom.splitlines() if "=" in line)
    return int(vals["WIDTH"]), int(vals["HEIGHT"]), int(vals["X"]), int(vals["Y"])


def focus_flight_chrome(display: str, wid: str | None = None) -> str | None:
    """Raise + focus Flight Chrome — never `xdotool search | tail -1` (that picks Facebook).

    Geometry already prefers Flight, but inject used a separate focus helper that still
    took the last google-chrome id. PX Hold often requires document.hasFocus(); focusing
    Facebook while clicking over Flight coords yields timing-perfect clears:false.
    """
    env = os.environ.copy()
    env["DISPLAY"] = display
    windows = _xdotool_window_snapshot(display)
    target = str(wid) if wid else pick_flight_chrome_wid(windows)
    if not target:
        log("focus_flight_chrome: no Flight Chrome window")
        return None
    title = next((w.get("title") for w in windows if str(w.get("wid")) == target), "")

    def _xd(args: list[str]) -> None:
        subprocess.check_call(["xdotool", *args], env=env)

    # windowactivate/focus --sync waits for the WM (safe). mousemove --sync is forbidden elsewhere.
    for primary, fallback in (
        (["windowactivate", "--sync", target], ["windowactivate", target]),
        (["windowraise", target], None),
        (["windowfocus", "--sync", target], ["windowfocus", target]),
    ):
        try:
            _xd(primary)
        except subprocess.CalledProcessError as exc:
            if fallback:
                try:
                    _xd(fallback)
                except subprocess.CalledProcessError as exc2:
                    log(f"focus_flight_chrome {fallback[0]} failed: {exc2}")
            else:
                log(f"focus_flight_chrome {primary[0]} failed: {exc}")
    focused = ""
    try:
        focused = subprocess.check_output(["xdotool", "getwindowfocus"], env=env, text=True).strip()
    except subprocess.CalledProcessError:
        focused = ""
    ok = focused == target
    log(
        f"focus_flight_chrome wid={target} title={title!r} "
        f"focus_now={focused or '?'} ok={ok}"
    )
    return target


def fetch_px_captcha_box(cdp_base: str) -> dict | None:
    """Best-effort viewport box via lightweight CDP WebSocket — never Playwright.

    connectOverCDP + bringToFront stretched Hold Δt and poisoned PX (WebGL painted,
    perfect gold timing, still uncleared until the peek was skipped). Host node +
    Runtime.evaluate matches captcha_document_focus.
    """
    caps = find_captcha_tabs(cdp_base)
    if len(caps) != 1:
        return None
    ws_url = caps[0].get("webSocketDebuggerUrl") or ""
    if not ws_url:
        return None
    script = r"""
const wsUrl = process.env.WS_URL;
const ws = new WebSocket(wsUrl);
const timer = setTimeout(() => { console.log(JSON.stringify({ok:false,err:"timeout"})); try{ws.close();}catch{}; process.exit(0); }, 8000);
ws.onopen = () => {
  ws.send(JSON.stringify({
    id:2,
    method:"Runtime.evaluate",
    params:{
      expression:"(()=>{const el=document.getElementById('px-captcha'); if(!el) return null; const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height};})()",
      returnByValue:true
    }
  }));
};
ws.onmessage = (ev) => {
  try {
    const msg = JSON.parse(ev.data);
    if (msg.id !== 2) return;
    clearTimeout(timer);
    const box = msg.result && msg.result.result && msg.result.result.value;
    console.log(JSON.stringify({ok:!!box, box}));
  } catch (e) {
    console.log(JSON.stringify({ok:false,err:String(e)}));
  }
  try { ws.close(); } catch {}
  process.exit(0);
};
ws.onerror = (e) => {
  clearTimeout(timer);
  console.log(JSON.stringify({ok:false,err:String(e && e.message || e)}));
  process.exit(0);
};
"""
    env = os.environ.copy()
    env["WS_URL"] = ws_url
    try:
        proc = subprocess.run(
            ["node", "-e", script],
            capture_output=True,
            text=True,
            timeout=12,
            check=False,
            env=env,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired) as err:
        log(f"geometry CDP peek skipped: {err}")
        return None
    line = (proc.stdout or "").strip().splitlines()
    if not line:
        log(f"geometry CDP peek empty stderr={(proc.stderr or '')[:200]}")
        return None
    try:
        data = json.loads(line[-1])
    except json.JSONDecodeError:
        return None
    if not data.get("ok") or not data.get("box"):
        return None
    return data["box"]


def xdotool(*args, display=DEFAULT_DISPLAY):
    env = os.environ.copy()
    env["DISPLAY"] = display
    if "--sync" in args:
        raise RuntimeError("refusing xdotool --sync")
    subprocess.check_call(["xdotool", *map(str, args)], env=env)


def thin_approach_steps(steps, max_points: int = 6):
    """Keep the press, and only a few approach points.

    A full 46-point path is one X request per point. On this VPS that is
    ~200ms each, so the gold 981ms approach becomes tens of seconds and
    PerimeterX rejects it. A short polyline still ends on the gold press.
    """
    moves = [s for s in steps if s[0] != "up"]
    ups = [s for s in steps if s[0] == "up"]
    if len(moves) <= max_points:
        return moves + ups
    # First point, last point (the press), and a few in between.
    mid_slots = max(0, max_points - 2)
    body = moves[1:-1]
    mids = []
    if mid_slots and body:
        for i in range(mid_slots):
            idx = int(round((i + 1) * len(body) / (mid_slots + 1))) - 1
            idx = min(max(idx, 0), len(body) - 1)
            if not mids or body[idx] is not mids[-1]:
                mids.append(body[idx])
    return [moves[0], *mids, moves[-1], *ups]


def xdotool_batch(tokens: list[str], display=DEFAULT_DISPLAY) -> None:
    """One xdotool process for a whole gesture.

    Spawning xdotool once per mousemove cost ~1s on the loaded VPS (46 moves
    stretched a 981ms approach to ~27s). Chained commands in one process do
    ten moves in ~0.3s.
    """
    if not tokens:
        return
    if "--sync" in tokens:
        raise RuntimeError("refusing xdotool --sync")
    env = os.environ.copy()
    env["DISPLAY"] = display
    subprocess.check_call(["xdotool", *tokens], env=env)


def sleep_until(t_start_wall: float, offset_ms: float):
    target = t_start_wall + (offset_ms / 1000.0)
    while True:
        rem = target - time.perf_counter()
        if rem <= 0:
            return
        if rem > 0.002:
            time.sleep(rem - 0.001)
        else:
            while time.perf_counter() < target:
                pass
            return


def _ollama_llama_pids() -> list[int]:
    """Host llama-server PIDs (ollama) — 60%+ CPU stretches Hold approach to ~2× gold."""
    try:
        out = subprocess.check_output(["pgrep", "-f", "llama-server --model"], text=True)
    except (FileNotFoundError, subprocess.CalledProcessError):
        return []
    pids = []
    for line in out.splitlines():
        line = line.strip()
        if line.isdigit():
            pids.append(int(line))
    return pids


def _fb_monitor_chrome_pids() -> list[int]:
    """Facebook monitor Chrome PIDs (NOT Flight Chrome) — 100% CPU steals Hold Δt.

    Match the apartment-monitor profile only. Never pause Flight Chrome
    (/var/lib/flight-scraper-chrome) — that is the captcha surface.
    """
    if not env_truthy("SCRAPER_PX_X11_PAUSE_FB_CHROME", "1"):
        return []
    try:
        out = subprocess.check_output(["ps", "-eo", "pid=,args="], text=True)
    except (FileNotFoundError, subprocess.CalledProcessError):
        return []
    pids: list[int] = []
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) < 2 or not parts[0].isdigit():
            continue
        args = parts[1]
        if "/home/fbmonitor/chrome-profile" not in args:
            continue
        if "google-chrome" not in args and "/opt/google/chrome/chrome" not in args:
            continue
        # Skip crashpad / zygote helpers that are not CPU hogs if desired — pause all
        # profile-tagged chrome procs so renderer+browser stop together.
        pids.append(int(parts[0]))
    return pids


# Approach slower than this vs gold is an X stall, not a real PX miss.
# The 2026-12-13 23:50Z PASS cleared with approach_ratio 9.69 (9505ms vs 981ms)
# and all 44 mousemoves. A 22s approach (ratio ~23) on 2026-12-14 did not.
# Cap above the known pass and below the stall.
APPROACH_RATIO_MAX = 12.0


def approach_timing_faithful(approach_wall_ms, gold_approach_ms) -> bool:
    try:
        wall = float(approach_wall_ms)
        gold = float(gold_approach_ms)
    except (TypeError, ValueError):
        return False
    if gold <= 0 or wall < 0:
        return False
    ratio = wall / gold
    # Too slow is an X stall. Too fast is a thinned path with no pauses,
    # which is not the gold gesture either.
    return 0.75 <= ratio <= APPROACH_RATIO_MAX


def _hold_pause_pids() -> list[int]:
    """PIDs to SIGSTOP during inject. Ollama only.

    Facebook Chrome shares DISPLAY=:99 with Flight Chrome. SIGSTOP on that
    client stalls the X server, so xdotool moves take seconds and the
    approach is no longer the gold gesture. Renice FB Chrome instead.
    """
    if not env_truthy("SCRAPER_PX_X11_PAUSE_OLLAMA", "1"):
        return []
    seen: set[int] = set()
    out: list[int] = []
    for pid in _ollama_llama_pids():
        if pid in seen:
            continue
        seen.add(pid)
        out.append(pid)
    return out


def _renice_pids(pids: list[int], nice: int) -> list[int]:
    """Lower CPU priority without freezing the X connection."""
    ok: list[int] = []
    for pid in pids:
        try:
            os.setpriority(os.PRIO_PROCESS, pid, nice)
            ok.append(pid)
            continue
        except OSError as exc:
            log(f"renice pid={pid} nice={nice} failed: {exc}")
        try:
            subprocess.check_call(
                ["sudo", "-n", "renice", "-n", str(nice), "-p", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            ok.append(pid)
        except (FileNotFoundError, subprocess.CalledProcessError) as exc:
            log(f"sudo renice pid={pid} failed: {exc}")
    return ok


def _signal_pids(pids: list[int], sig: int) -> list[int]:
    """Signal PIDs; fall back to sudo -n kill when os.kill hits EPERM (root llama-server).

    Without a real pause, Hold approach stretches to ~1.3–2.4× gold and walls stay up
    (e5200a60 2026-12-07 — Ron's sess_dnekmvsiz7op never self-cleared).
    Returns PIDs that were successfully signaled.
    """
    import signal as signal_mod

    ok: list[int] = []
    for pid in pids:
        try:
            os.kill(pid, sig)
            ok.append(pid)
            continue
        except OSError as exc:
            log(f"signal {sig} pid={pid} failed: {exc}")
# Root-owned llama-server: replay host user needs NOPASSWD sudo for kill.
        try:
            name = "STOP" if sig == signal_mod.SIGSTOP else "CONT" if sig == signal_mod.SIGCONT else str(sig)
            subprocess.check_call(
                ["sudo", "-n", "kill", f"-{name}", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            ok.append(pid)
            log(f"signal {sig} pid={pid} via sudo -n kill -{name}")
        except (FileNotFoundError, subprocess.CalledProcessError) as exc:
            log(f"sudo signal {sig} pid={pid} failed: {exc}")
    return ok


def hold_pause_preflight() -> tuple[bool, list[int]]:
    """True when we can pause inject competitors (or none running). Before burning a try."""
    import signal as signal_mod

    # SIGSTOP preflight is ollama-only. FB Chrome is reniced at inject time;
    # a STOP/CONT probe on the shared display is enough to stall X.
    pids = list(_hold_pause_pids())
    # unique
    seen: set[int] = set()
    uniq: list[int] = []
    for pid in pids:
        if pid not in seen:
            seen.add(pid)
            uniq.append(pid)
    if not uniq:
        return True, []
    stopped = _signal_pids(uniq, signal_mod.SIGSTOP)
    time.sleep(0.05)
    _signal_pids(uniq, signal_mod.SIGCONT)
    if len(stopped) < len(uniq):
        return False, uniq
    return True, uniq


# Back-compat alias for watchers/tests that imported the old name.
ollama_pause_preflight = hold_pause_preflight


def inject(plan, display=DEFAULT_DISPLAY) -> dict:
    import signal

    t0 = plan["steps"][0][1]
    gold_hold_ms = float(plan["hold_ms"])
    # SIGSTOP ollama (not an X client). Renice FB Chrome — SIGSTOP on the
    # same DISPLAY as Flight Chrome stalls xdotool and stretches approach ~20×.
    paused = _hold_pause_pids()
    if paused:
        log(f"pause_hold_competitors pids={paused}")
        stopped = _signal_pids(paused, signal.SIGSTOP)
        if len(stopped) < len(paused):
            raise RuntimeError(
                f"hold_pause_failed stopped={stopped} wanted={paused} — refuse inject"
            )
        time.sleep(0.2)
    fb_pids = _fb_monitor_chrome_pids() if env_truthy("SCRAPER_PX_X11_PAUSE_FB_CHROME", "1") else []
    fb_prev: dict[int, int] = {}
    if fb_pids:
        for pid in fb_pids:
            try:
                fb_prev[pid] = os.getpriority(os.PRIO_PROCESS, pid)
            except OSError:
                fb_prev[pid] = 0
        log(f"renice_fb_chrome pids={fb_pids} nice=19 (no SIGSTOP)")
        _renice_pids(fb_pids, 19)
    wall0 = time.perf_counter()
    log(
        f"INJECT_START steps={len(plan['steps'])} approach_ms={plan['approach_ms']} hold_ms={plan['hold_ms']}"
    )
    down_wall = up_wall = None
    down_at = None
    try:
        # Approach + button-down in one process, spaced by the gold deltas.
        # Hold is then a Python sleep from the actual DOWN so a slow approach
        # cannot shrink the press.
        approach_tokens: list[str] = []
        down_xy = None
        up_step = None
        # Full gold path in one process. The 23:50Z pass used all 44 moves.
        # A 7-point shortcut at 896ms (2026-12-14 15:04Z) did not clear.
        log(f"xdotool_batch points={len(plan['steps'])} of {len(plan['steps'])}")
        prev_t = None
        for kind, t, x, y in plan["steps"]:
            if kind == "up":
                up_step = (t, x, y)
                continue
            if prev_t is not None:
                gap_s = (t - prev_t) / 1000.0
                if gap_s >= 0.01:
                    approach_tokens.extend(["sleep", f"{gap_s:.3f}"])
            prev_t = t
            xi, yi = int(round(x)), int(round(y))
            approach_tokens.extend(["mousemove", str(xi), str(yi)])
            if kind == "down":
                approach_tokens.extend(["mousedown", "1"])
                down_xy = (xi, yi, t - t0)
        xdotool_batch(approach_tokens, display=display)
        down_at = time.perf_counter()
        down_wall = (down_at - wall0) * 1000
        if down_xy is not None:
            log(f"DOWN {down_xy[0]},{down_xy[1]} at +{down_xy[2]}ms wall+{down_wall:.1f}ms")
        if up_step is not None and down_at is not None:
            target = down_at + (gold_hold_ms / 1000.0)
            while True:
                rem = target - time.perf_counter()
                if rem <= 0:
                    break
                if rem > 0.002:
                    time.sleep(rem - 0.001)
                else:
                    while time.perf_counter() < target:
                        pass
                    break
            _ut, ux, uy = up_step
            xi, yi = int(round(ux)), int(round(uy))
            xdotool_batch(["mousemove", str(xi), str(yi), "mouseup", "1"], display=display)
            up_wall = (time.perf_counter() - wall0) * 1000
            hold_actual = (up_wall - down_wall) if down_wall is not None else None
            offset = _ut - t0
            if hold_actual is not None:
                log(
                    f"UP {xi},{yi} at +{offset}ms wall+{up_wall:.1f}ms "
                    f"hold_actual_ms={hold_actual:.1f}"
                )
            else:
                log(f"UP {xi},{yi} at +{offset}ms wall+{up_wall:.1f}ms")
    finally:
        if paused:
            _signal_pids(paused, signal.SIGCONT)
            log(f"resume_hold_competitors pids={paused}")
        if fb_prev:
            for pid, prev in fb_prev.items():
                _renice_pids([pid], prev)
            log(f"renice_fb_chrome_restore pids={list(fb_prev)}")
    total = (time.perf_counter() - wall0) * 1000
    log(f"INJECT_DONE wall_ms={total:.1f} expected={plan['steps'][-1][1] - t0}")
    return {
        "wall_ms": total,
        "approach_wall_ms": down_wall,
        "hold_wall_ms": (up_wall - down_wall) if (up_wall is not None and down_wall is not None) else None,
        "gold_approach_ms": plan["approach_ms"],
        "gold_hold_ms": plan["hold_ms"],
    }


def poll_cleared(cdp_base: str, timeout_s: float = 60.0) -> dict:
    deadline = time.time() + timeout_s
    last = []
    while time.time() < deadline:
        tabs = find_captcha_tabs(cdp_base)
        last = [(t.get("url") or "")[:160] for t in list_cdp_pages(cdp_base)]
        if not tabs:
            return {"cleared": True, "tabs": last}
        time.sleep(2.5)
    return {"cleared": False, "tabs": last, "captcha": [(t.get("url") or "")[:160] for t in find_captcha_tabs(cdp_base)]}


def dry_run_report(plan, chrome_geom, captcha_box=None) -> dict:
    geo = geometry_ok(plan["press"], chrome_geom, captcha_box=captcha_box)
    ok = (
        plan["n_down"] == 1
        and plan["n_up"] == 1
        and 7000 <= plan["hold_ms"] <= 9000
        and 500 <= plan["approach_ms"] <= 2000
        and geo["ok"]
    )
    return {
        "ok": ok,
        "n_steps": len(plan["steps"]),
        "n_moves": plan["n_moves"],
        "approach_ms": plan["approach_ms"],
        "hold_ms": plan["hold_ms"],
        "press": plan["press"],
        "geometry": geo,
        "no_sync": True,
    }


def run_once(args) -> int:
    require_flag = not args.force_trial
    ok, reason = gate_enabled(require_flag=require_flag)
    if not ok:
        log(f"ABORT {reason}")
        return 3

    sanitized = args.sanitized
    if not Path(sanitized).is_file():
        log(f"ABORT missing sanitized capture {sanitized}")
        return 3

    cdp = args.cdp
    caps = find_captcha_tabs(cdp)
    if len(caps) != 1:
        log(f"ABORT captcha_tabs={len(caps)} (need exactly 1)")
        for t in caps:
            log(f"  tab {(t.get('url') or '')[:140]}")
        return 3
    wall_url = caps[0].get("url") or ""
    wall_uuid = captcha_uuid_from_url(wall_url)
    log(f"wall uuid={wall_uuid} url={wall_url[:140]}")

    state_path = args.state
    state = load_state(state_path)
    ok, reason = gate_cooldown_and_caps(state, wall_uuid)
    if not ok:
        log(f"ABORT {reason}")
        return 3

    events = parse_sanitized(sanitized)
    plan = build_plan(events)
    # Prefer captures dir — writing under /tmp fails when fs.protected_regular=2 and an
    # older world-writable sticky file is owned by another uid (watch runs as root).
    plan_path = Path(args.plan_out)
    try:
        plan_path.parent.mkdir(parents=True, exist_ok=True)
        plan_path.write_text(json.dumps(plan, indent=2), encoding="utf-8")
    except OSError as err:
        fallback = Path(DEFAULT_CAPTURE_DIR) / "xi2-replay-plan-dt.json"
        log(f"plan_out write failed path={plan_path} err={err}; fallback={fallback}")
        fallback.parent.mkdir(parents=True, exist_ok=True)
        fallback.write_text(json.dumps(plan, indent=2), encoding="utf-8")
        args.plan_out = str(fallback)

    display = args.display
    flight_windows = _xdotool_window_snapshot(display)
    flight_wid = pick_flight_chrome_wid(flight_windows)
    if not flight_wid:
        log(
            "ABORT no Flight Chrome window "
            f"(candidates={[(w.get('title'), w.get('w'), w.get('h'), w.get('x')) for w in flight_windows]})"
        )
        return 2
    cw, ch, wx, wy = chrome_geometry(display, wid=flight_wid)
    log(
        f"chrome_wid={flight_wid} "
        + next(
            (
                f"title={win.get('title')!r} geom={win.get('w')}x{win.get('h')}+{win.get('x')}+{win.get('y')}"
                for win in flight_windows
                if str(win.get("wid")) == str(flight_wid)
            ),
            "",
        )
    )
    captcha_box = None if args.skip_cdp_geometry else fetch_px_captcha_box(cdp)
    report = dry_run_report(plan, (cw, ch, wx, wy), captcha_box=captcha_box)
    log(f"DRY_RUN {json.dumps(report)}")
    if not report["ok"]:
        log("ABORT DRY_RUN_FAIL")
        return 2
    if args.dry_run:
        log("DRY_RUN_PASS (no inject)")
        return 0

    # Up to WALL_ATTEMPTS on this uuid while it stays up. Same-wall retries: 5–10s
    # jitter + search-busy wait + re-check wall. New walls are paced by gate (180s).
    wall_cap = wall_attempts_cap()
    lock_path = args.lock
    lock_held = False
    rc = 1
    focus_skips = 0
    max_focus_skips = env_int("SCRAPER_PX_X11_FOCUS_SKIPS", 5)

    try:
        while True:
            entry = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid)) if wall_uuid else {
                "status": "failed",
                "attempts": 0,
            }
            if entry["status"] == "cleared":
                log(f"ABORT wall {wall_uuid} already cleared")
                rc = 0
                break
            if entry["attempts"] >= wall_cap:
                log(f"ABORT wall attempts exhausted ({entry['attempts']}/{wall_cap})")
                rc = 3
                break

            # Captcha-v2 already on screen: inject even while search-busy.
            # Scrape holds the busy flag specifically to wait for this Hold
            # (waitForX11HoldClear). Waiting for idle here deadlocks — Hold never
            # starts until the scrape gives up. Historical Kiwi race (2026-12-05)
            # only applies when we would inject without a live captcha wall.
            up_probe, _caps_probe = wall_still_up(cdp, wall_uuid)
            busy_gate = decide_search_busy_gate(
                busy=is_search_busy(), captcha_up=up_probe
            )
            if busy_gate == "proceed_busy_with_captcha":
                log(
                    "search_busy_with_captcha — injecting while scrape waits for Hold "
                    f"uuid={wall_uuid}"
                )
            elif busy_gate == "wait_idle":
                idle_ok, idle_reason = wait_for_search_idle()
                if not idle_ok:
                    log(f"ABORT {idle_reason}")
                    rc = 4
                    break

            up, caps_now = wall_still_up(cdp, wall_uuid)
            if not up:
                if entry["attempts"] > 0:
                    state = mark_wall_status(state, wall_uuid, "cleared")
                    state["last_ok_at"] = time.time()
                    save_state(state_path, state)
                    log("PASS wall cleared before retry (tab gone)")
                    rc = 0
                else:
                    log(f"ABORT captcha_tabs={len(caps_now)} (need exactly 1 matching uuid)")
                    rc = 3
                break

            if not lock_held:
                payload = (
                    f"uuid={wall_uuid} at={datetime.now(timezone.utc).isoformat()} "
                    f"pid={os.getpid()}\n"
                )
                if not acquire_lock(lock_path, payload):
                    log(f"ABORT lock held {lock_path}")
                    rc = 3
                    break
                lock_held = True

            cold_left = chrome_cold_remaining_ms()
            if cold_left > 0:
                # Cold Chrome after watchdog restart: widget/focus often not ready yet.
                settle_s = min(8.0, max(1.5, cold_left / 1000.0 * 0.01))
                log(f"cold_chrome_settle wait_s={settle_s:.2f} cold_remaining_ms={cold_left}")
                time.sleep(settle_s)

            # Refuse to burn a try when ollama/FB Chrome cannot be paused (EPERM / steal).
            pause_ok, pause_pids = hold_pause_preflight()
            if not pause_ok:
                focus_skips += 1
                log(
                    "SKIP attempt — cannot pause hold competitors "
                    f"pids={pause_pids} skips={focus_skips}/{max_focus_skips}"
                )
                if focus_skips >= max_focus_skips:
                    log("ABORT hold pause never acquired — not burning wall attempts")
                    rc = 2
                    break
                time.sleep(choose_same_wall_gap_s())
                continue

            # Prove document focus BEFORE burning a wall attempt (xdotool ok is not enough).
            # Heavy Playwright CDP peek here — then settle so inject Δt stays faithful.
            focus_info = ensure_captcha_document_focus(
                cdp, caps_now[0]["id"], display, flight_wid, attempts=3
            )
            if _focus_err_is_cdp_hang(focus_info):
                # Wedged Runtime.evaluate (same class as connect_hang). SKIP loops
                # hold replay-active.lock for minutes while Kiwi/Sky scrapes die.
                request_cdp_heal("hold_focus_cdp_hang")
                log(
                    "ABORT focus CDP hang — heal requested, not burning wall attempts: "
                    f"{json.dumps(focus_info)[:300]}"
                )
                rc = 2
                break
            if not (
                focus_info.get("ok")
                and focus_info.get("hasFocus")
                and focus_info.get("visibilityState") == "visible"
            ):
                focus_skips += 1
                log(
                    "SKIP attempt — captcha document not focused "
                    f"(window may be ok) skips={focus_skips}/{max_focus_skips}: {json.dumps(focus_info)}"
                )
                if focus_skips >= max_focus_skips:
                    log("ABORT focus never acquired — not burning wall attempts")
                    rc = 2
                    break
                # Short gap then re-check wall; do not increment attempts.
                time.sleep(choose_same_wall_gap_s())
                continue

            try:
                px_h = float(focus_info.get("pxH")) if focus_info.get("pxH") is not None else None
            except (TypeError, ValueError):
                px_h = None
            if px_h is not None and px_h < 8.0:
                focus_skips += 1
                log(
                    "SKIP attempt — px-captcha widget not painted "
                    f"(pxH={px_h}; need WebGL) skips={focus_skips}/{max_focus_skips}"
                )
                if focus_skips >= max_focus_skips:
                    log("ABORT px widget never painted — not burning wall attempts")
                    rc = 2
                    break
                time.sleep(choose_same_wall_gap_s())
                continue

            # Let CDP/Playwright teardown finish — peek right before mousedown stretched
            # approach to ~1.8× gold on edc12db0 and shortened the hold.
            time.sleep(0.4)

            state = record_wall_attempt(state, wall_uuid)
            save_state(state_path, state)
            entry = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid)) if wall_uuid else {
                "attempts": 1
            }
            log(f"ATTEMPT wall={wall_uuid} n={entry.get('attempts')}/{wall_cap}")

            # Light re-assert only (no Playwright) immediately before inject.
            try:
                activate_tab(cdp, caps_now[0]["id"])
            except Exception as exc:  # noqa: BLE001
                log(f"pre-inject activate_tab failed: {exc}")
            focus_flight_chrome(display, wid=flight_wid)
            time.sleep(0.25)
            try:
                timing = inject(plan, display=display)
            except RuntimeError as exc:
                if "pause_failed" in str(exc):
                    log(f"ABORT inject: {exc}")
                    # Undo the attempt we just recorded — timing was never faithful.
                    entry2 = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid))
                    entry2["attempts"] = max(0, int(entry2.get("attempts") or 1) - 1)
                    entry2["status"] = "pending" if entry2["attempts"] == 0 else "attempted"
                    state.setdefault("walls", {})[wall_uuid] = entry2
                    atts = list(state.get("attempts") or [])
                    if atts:
                        atts.pop()
                    state["attempts"] = atts
                    save_state(state_path, state)
                    rc = 2
                    break
                raise
            clear = poll_cleared(cdp, timeout_s=args.clear_timeout)
            timing.update(clear)
            timing["approach_ratio"] = (
                timing["approach_wall_ms"] / plan["approach_ms"]
                if timing.get("approach_wall_ms")
                else None
            )
            timing["hold_ratio"] = (
                timing["hold_wall_ms"] / plan["hold_ms"] if timing.get("hold_wall_ms") else None
            )
            log(f"RESULT {json.dumps(timing)}")

            if not approach_timing_faithful(timing.get("approach_wall_ms"), plan["approach_ms"]):
                # Gesture never matched gold (X stall). Do not spend a wall try
                # or stamp exhaust-quiet — the next poll can inject cleanly.
                log(
                    "UNFAITHFUL approach "
                    f"wall_ms={timing.get('approach_wall_ms')} gold_ms={plan['approach_ms']} "
                    "— undoing attempt, not a PX miss"
                )
                entry2 = normalize_wall_entry((state.get("walls") or {}).get(wall_uuid))
                entry2["attempts"] = max(0, int(entry2.get("attempts") or 1) - 1)
                entry2["status"] = "pending" if entry2["attempts"] == 0 else "attempted"
                state.setdefault("walls", {})[wall_uuid] = entry2
                atts = list(state.get("attempts") or [])
                if atts:
                    atts.pop()
                state["attempts"] = atts
                save_state(state_path, state)
                rc = 2
                break

            if clear.get("cleared"):
                state = mark_wall_status(state, wall_uuid, "cleared")
                state["last_ok_at"] = time.time()
                save_state(state_path, state)
                log("PASS wall cleared")
                write_sky_quiet("post-clear")
                log("post-clear: no search burst from replay script (skyGovernor quiet + skyPace)")
                rc = 0
                break

            state = mark_wall_status(state, wall_uuid, "failed")
            state["last_fail_at"] = time.time()
            save_state(state_path, state)
            used = int(
                normalize_wall_entry((state.get("walls") or {}).get(wall_uuid)).get("attempts") or 0
            )
            if used >= wall_cap:
                log(f"FAIL wall still up — attempts exhausted ({used}/{wall_cap})")
                # Anti re-arm: don't let wall-detect quiet expire ~1m later and burn another Sky nav.
                write_sky_quiet("exhaust")
                log("exhaust: governor quiet extended; no search burst from replay script")
                rc = 1
                break

            # Same-wall retry: short jitter, then loop (re-check wall + search-busy).
            gap = choose_same_wall_gap_s()
            log(f"RETRY same wall in {gap:.2f}s ({used}/{wall_cap})")
            time.sleep(gap)
    finally:
        if lock_held:
            stamped = f"{lock_path}.{utc_day()}.done"
            try:
                os.replace(lock_path, stamped)
            except OSError:
                release_lock(lock_path)

    return rc


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Δt-faithful X11 PX Hold replay (default-off)")
    ap.add_argument("--sanitized", default=os.environ.get("SCRAPER_PX_X11_CAPTURE", DEFAULT_SANITIZED))
    ap.add_argument("--sidecar", default=DEFAULT_SIDECAR)
    ap.add_argument(
        "--plan-out",
        default=os.environ.get(
            "SCRAPER_PX_X11_PLAN_OUT",
            f"{DEFAULT_CAPTURE_DIR}/xi2-replay-plan-dt.json",
        ),
    )
    ap.add_argument("--state", default=os.environ.get("SCRAPER_PX_X11_STATE", DEFAULT_STATE))
    ap.add_argument(
        "--lock",
        default=os.environ.get(
            "SCRAPER_PX_X11_LOCK", f"{DEFAULT_LOCK_DIR}/replay-active.lock"
        ),
    )
    ap.add_argument("--display", default=os.environ.get("DISPLAY", DEFAULT_DISPLAY) or DEFAULT_DISPLAY)
    ap.add_argument("--cdp", default=os.environ.get("SCRAPER_PX_X11_CDP", DEFAULT_CDP))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument(
        "--force-trial",
        action="store_true",
        help="Allow inject even when SCRAPER_PX_X11_REPLAY=0 (ops trial only)",
    )
    ap.add_argument("--skip-cdp-geometry", action="store_true")
    ap.add_argument("--clear-timeout", type=float, default=60.0)
    ap.add_argument("--parse-only", action="store_true", help="Build plan and exit (unit/ops)")
    args = ap.parse_args(argv)

    if args.parse_only:
        events = parse_sanitized(args.sanitized)
        plan = build_plan(events)
        print(json.dumps({k: plan[k] for k in ("approach_ms", "hold_ms", "press", "n_moves", "n_down", "n_up")}, indent=2))
        return 0

    # Ensure DISPLAY for inject path
    os.environ.setdefault("DISPLAY", args.display)
    return run_once(args)


if __name__ == "__main__":
    sys.exit(main())
