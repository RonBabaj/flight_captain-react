#!/usr/bin/env python3
"""Return 0 when live SHA equals expect or is a descendant of expect.

Used by the Ship-to-VPS GitHub Actions workflow so superseded runs go green
when the server has already pulled a newer main commit.

Usage: sha_covers_expect.py EXPECT_SHA LIVE_SHA [owner/repo]
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.request


def covers(expect: str, got: str, repo: str) -> tuple[bool, str]:
    expect = (expect or "").strip()
    got = (got or "").strip()
    if not expect or not got:
        return False, "missing sha"
    if got == expect or expect.startswith(got) or got.startswith(expect[:12]):
        return True, f"exact/prefix expect={expect[:12]} got={got[:12]}"

    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    url = f"https://api.github.com/repos/{repo}/compare/{expect}...{got}"
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            **({"Authorization": f"Bearer {token}"} if token else {}),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.load(resp)
        status = (data.get("status") or "").lower()
        # identical: same commit. ahead: got is a descendant of expect.
        if status in ("identical", "ahead"):
            return True, f"compare status={status} expect={expect[:12]} got={got[:12]}"
        return False, f"compare status={status} (need identical|ahead)"
    except Exception as exc:  # noqa: BLE001 — fall through to local git
        compare_err = f"compare API unavailable: {exc}"

    try:
        subprocess.run(
            ["git", "fetch", "--depth=1", "origin", got],
            check=False,
            capture_output=True,
            timeout=60,
        )
        r = subprocess.run(
            ["git", "merge-base", "--is-ancestor", expect, got],
            capture_output=True,
            timeout=30,
        )
        if r.returncode == 0:
            return True, f"merge-base ancestor expect={expect[:12]} got={got[:12]}"
        return False, f"{compare_err}; merge-base not ancestor"
    except Exception as exc:  # noqa: BLE001
        return False, f"{compare_err}; merge-base fallback failed: {exc}"


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) < 2:
        print("usage: sha_covers_expect.py EXPECT LIVE [owner/repo]", file=sys.stderr)
        return 2
    expect, got = argv[0], argv[1]
    repo = argv[2] if len(argv) > 2 else (
        os.environ.get("GH_REPO")
        or os.environ.get("GITHUB_REPOSITORY")
        or "RonBabaj/flight_captain-react"
    )
    ok, msg = covers(expect, got, repo)
    print(msg)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

# back-to-back ship verify marker
