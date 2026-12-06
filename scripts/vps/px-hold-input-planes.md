# PX Hold input planes (ops note)

**Prod: keep `SCRAPER_PX_SOLVE_ATTEMPTS=0`.** This note explains *why* human VNC clears PerimeterX Press & Hold while Playwright CDP mouse does not, and sketches an OS-level experiment. It does **not** enable auto-Hold.

## Two planes

```text
Program (does not clear historically):
  flight-scraper → Playwright connectOverCDP
    → Runtime.enable + utility world + page.mouse.*
    → Input.dispatchMouseEvent (mouseMoved / mousePressed / mouseReleased)
    → captcha-v2 sensor (telemetry looks automated / still pointer)

Human (clears):
  VNC client → x11vnc → X11 on DISPLAY :99
    → Chrome Aura/X11 pointer path
    → captcha-v2 sensor (human timing + mid-hold motion)
```

Code: `services/flight-scraper/src/browser/perimeterx.js` (`pressHoldAt` is static during the hold window). Chrome launch: `scripts/vps/ensure-flight-chrome.sh`. VNC: `scripts/vps/ensure-flight-vnc.sh`.

## Soft replication candidate (explicit ops only)

Closest to VNC without a human: **xdotool on `DISPLAY=:99`** (same X socket), one attempt with mid-hold jitter — not Playwright mouse. Risks: failed/spam holds amplify PX ban score on the sticky profile/IP.

Dry check (safe — does not click captcha):

```bash
export DISPLAY=:99
xdotool getmouselocation --shell
xdotool search --class 'google-chrome' || xdotool search --name 'Skyscanner'
# Do not mousedown on captcha unless an operator explicitly chooses to experiment.
```

Acceptance if ever experimented: one hold leaves `captcha-v2`; then a single paced sky search — never wire into scraper defaults.

## Opt-in X11 Δt replay (default off)

Proven path (trial 2, 2026-12-05): replay Ron’s sanitized `xinput test-xi2` stream with **sleep-until Δt** and **no** `xdotool mousemove --sync` (sync stretched approach ~47× and failed).

| Piece | Role |
| --- | --- |
| `scripts/vps/px-x11-hold-replay.py` | Parse gold → plan → geometry gate → one-shot XTEST inject + clear poll |
| `scripts/vps/px-x11-hold-replay-watch.sh` | Read-only CDP poll for natural `captcha-v2`; invoke replay when `SCRAPER_PX_X11_REPLAY=1` |
| Gold on VPS | `/var/lib/flight-scraper/px-hold-captures/sanitized-*.xi2.log` (+ sidecar) — **not** in git |
| Flag | `SCRAPER_PX_X11_REPLAY=0` default; kill `SCRAPER_PX_X11_REPLAY_KILL=1`; `SCRAPER_PX_X11_REPLAY_DAILY_CAP` default **4** |

Keep `SCRAPER_PX_SOLVE_ATTEMPTS=0`. X11 replay is a separate plane from CDP Hold.
