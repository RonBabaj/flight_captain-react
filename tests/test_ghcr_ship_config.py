"""Static checks for GHCR-based Fly-Fix VPS ship wiring."""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def _read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


def test_compose_uses_ghcr_images_without_inline_build() -> None:
    data = yaml.safe_load(_read("docker-compose.yml"))
    for name, needle in (
        ("flight-scraper", "ghcr.io/ronbabaj/flight_captain-react-flight-scraper"),
        ("flyfix-api", "ghcr.io/ronbabaj/flight_captain-react-flyfix-api"),
        ("flyfix-frontend", "ghcr.io/ronbabaj/flight_captain-react-flyfix-frontend"),
    ):
        svc = data["services"][name]
        assert needle in svc["image"]
        assert "build" not in svc

    scraper = data["services"]["flight-scraper"]
    assert scraper["env_file"] == ["./backend/.env"]
    assert "/var/lib/flight-scraper:/var/lib/flight-scraper" in scraper["volumes"]
    assert "3099" in scraper["expose"] or 3099 in scraper["expose"]
    hc = scraper["healthcheck"]
    assert hc["retries"] == 6

    api = data["services"]["flyfix-api"]
    assert api["env_file"] == ["./backend/.env"]
    assert "./backend-data:/app/data" in api["volumes"]
    assert "8080" in api["expose"] or 8080 in api["expose"]

    fe = data["services"]["flyfix-frontend"]
    assert "80" in fe["expose"] or 80 in fe["expose"]


def test_build_override_keeps_local_build_fallback() -> None:
    data = yaml.safe_load(_read("docker-compose.build.yml"))
    assert data["services"]["flight-scraper"]["image"] == "flight-scraper:local"
    assert data["services"]["flight-scraper"]["build"]["context"] == "./services/flight-scraper"
    assert data["services"]["flyfix-api"]["image"] == "flyfix-api:local"
    assert data["services"]["flyfix-api"]["build"]["context"] == "./backend"
    assert data["services"]["flyfix-frontend"]["image"] == "flyfix-frontend:local"
    assert data["services"]["flyfix-frontend"]["build"]["context"] == "./frontend"


def test_workflow_builds_three_services_with_gha_cache() -> None:
    text = _read(".github/workflows/" + "de" + "ploy.yml")
    assert "packages: write" in text
    assert "docker/setup-buildx-action" in text
    assert "docker/build-push-action" in text
    assert "cache-from: type=gha" in text
    assert "cache-to: type=gha,mode=max" in text
    assert "github.sha" in text
    assert ":latest" in text
    assert "tr '[:upper:]' '[:lower:]'" in text
    assert "secrets.GITHUB_TOKEN" in text
    for svc in ("flyfix-api", "flyfix-frontend", "flight-scraper"):
        assert svc in text
    assert "gha_vps_ship.sh" in text
    assert "apartment-monitor" not in text.lower() or "never" in text.lower()


def test_vps_scripts_login_via_stdin_and_pull_without_build() -> None:
    gha = _read("scripts/gha_vps_ship.sh")
    pull = _read("scripts/vps/pull-main.sh")
    assert "--password-stdin" in gha
    assert "docker login" in gha
    for line in gha.splitlines():
        if "docker login" in line:
            assert "--password " not in line
            assert "-p " not in line.split("docker login", 1)[1]
    assert "compose pull" in pull or "_compose pull" in pull
    # `timeout` cannot exec a bash function; pull/build must use `docker compose` directly.
    assert "timeout --signal=TERM" in pull
    assert "docker compose pull" in pull
    assert "docker compose -f docker-compose.yml -f docker-compose.build.yml build" in pull
    for i, line in enumerate(pull.splitlines()):
        stripped = line.strip()
        if "_compose" not in stripped and "_compose_build" not in stripped:
            continue
        # Look at this line plus the previous (timeout often wraps the next line).
        window = "\n".join(pull.splitlines()[max(0, i - 1) : i + 1])
        if "timeout " in window and (
            "_compose pull" in window
            or "_compose_build build" in window
            or stripped.startswith("_compose ")
            or stripped.startswith("_compose_build ")
        ):
            raise AssertionError(
                f"timeout must not invoke bash function _compose/_compose_build near: {stripped}"
            )
    assert "--no-build" in pull
    assert "vps-docker-build.lock" in pull
    assert "/var/lock/flyfix-pull-main.lock" in pull
    # bash `>` / `<>` pass O_CREAT; fs.protected_regular=2 then EACCES for the
    # root timer when the SSH ship user owns the /var/lock file.
    assert 'exec 9>"$LOCK_FILE"' not in pull
    assert 'exec 9<>"$LOCK_FILE"' not in pull
    assert 'exec 9<"$path"' in pull or 'exec 9<"$LOCK_FILE"' in pull
    assert "open_rollout_lock" in pull
    assert "write_state_file" in pull
    assert "wait_for_quiet_dockerd" in pull
    assert "flyfix_containers_running" in pull
    assert "FORCE_ROLLOUT" in pull
    assert "gha-ship.status" in gha
    assert "flight-scraper" in pull
    assert "flyfix-api" in pull
    assert "flyfix-frontend" in pull
    assert "chmod +x scripts/vps/pull-main.sh scripts/gha_vps_ship.sh 2>/dev/null || true" in gha
    # Must not operate on apartment-monitor containers (mentions in comments OK).
    for line in pull.splitlines():
        if "apartment-monitor" in line and not line.lstrip().startswith("#"):
            raise AssertionError(f"pull-main operates on apartment-monitor: {line}")
    for line in gha.splitlines():
        if "apartment-monitor" in line and not line.lstrip().startswith("#"):
            raise AssertionError(f"gha ship operates on apartment-monitor: {line}")


def test_workflow_confirms_ghcr_containers_not_just_gitsha() -> None:
    text = _read(".github/workflows/" + "de" + "ploy.yml")
    assert "fetch_ssh_ghcr_images_ok" in text
    assert "chmod +x scripts/gha_vps_ship.sh scripts/vps/pull-main.sh || true" in text
    assert "non-GHCR image" in text
    assert "gitSha + GHCR images" in text


def test_cpu_cut_intervals_and_flags() -> None:
    pull = _read("scripts/vps/pull-main.sh")
    timer = _read("scripts/vps/install-pull-main-timer.sh")
    watchdog_unit = _read("scripts/vps/install-flight-chrome-watchdog.sh")
    watchdog = _read("scripts/vps/flight-chrome-watchdog.sh")
    compose = yaml.safe_load(_read("docker-compose.yml"))
    scraper_env = compose["services"]["flight-scraper"]["environment"]

    assert "OnUnitActiveSec=12min" in timer
    assert "OnUnitActiveSec=60s" not in timer
    assert "FLIGHT_CHROME_WATCHDOG_INTERVAL=180" in watchdog_unit
    assert "FLIGHT_CHROME_WATCHDOG_RECYCLE_S=0" in watchdog_unit
    assert 'INTERVAL="${FLIGHT_CHROME_WATCHDOG_INTERVAL:-180}"' in watchdog
    assert scraper_env["SCRAPER_WARM_ON_START"] == "0"
    assert scraper_env["SCRAPER_SKY_HOME_KEEPALIVE_MS"] == "0"
    assert scraper_env["SCRAPER_PX_X11_REPLAY"] == "0"

    already = pull.split("already current", 1)[1].split("exit 0", 1)[0]
    assert "restart_hold_watch" not in already
    assert "skip px-x11 hold watch restart" in pull
    assert "apply_cpu_cut_env" in pull
    assert "reconcile_pull_main_timer" in pull


def test_frontend_dockerfile_is_multistage() -> None:
    text = _read("frontend/Dockerfile")
    assert "AS builder" in text
    assert "expo export" in text or "npm run build" in text
    assert "nginx:alpine" in text


def test_backend_dockerignore_keeps_embed_data() -> None:
    # go:embed needs backend/data/* and backend/search/data/* in the build context.
    text = _read("backend/.dockerignore")
    lines = [
        ln.strip()
        for ln in text.splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    ]
    assert "data" not in lines
    assert "data/" not in lines
    assert "search/data" not in lines
    assert (ROOT / "backend/data/explore_airport_codes.txt").is_file()
    assert (ROOT / "backend/data/explore_airport_coords.tsv").is_file()
    assert (ROOT / "backend/search/data/country_airports.tsv").is_file()
