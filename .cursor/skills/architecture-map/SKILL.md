# Architecture map — refresh skill

Use this when the Fly-Fix **system architecture** changes (providers, scraper/Chrome/PX, production topology, caches, major frontend routes) or when asked to refresh architecture docs.

## Deliverables to keep in sync

1. **`README.md` → section `## Architecture`** — high-level diagram, component list, search data-flow blurb, production topology, links.
2. **`docs/architecture.md`** — deep dive (verified from code; mark unknowns **UNVERIFIED**).
3. **`docs/architecture.html`** — self-contained HTML mirror (inline CSS/SVG only; **no CDN**); navigable sections; sequence + Sky state diagrams.
4. **`services/flight-scraper/docs/sky-session-state.md`** — Sky tab / governor / cache ownership (update when Sky session model changes).

One-line reminder also lives under README Architecture (“Keeping docs in sync”).

## Method (do not guess)

1. Prefer **`graphify query` / `def` / `outline` / `callers`** first (see `.cursor/rules/graphify.mdc`).
2. Confirm by reading the lines graphify points to: `backend/server.go` mux, `backend/search/*`, `services/flight-scraper/src/**`, `frontend/src/navigation/**`, `docker-compose.yml`, the production Actions workflow under `.github/workflows/`, `scripts/vps/*`.
3. Optional **read-only** VPS check via SSH (`VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`): `docker ps`, systemd units, Xvfb/CDP ports, NPM domain → upstream. **Do not** change VPS state or run searches.
4. Env/secrets: **names only** (from `.env.example` / compose / workflow secrets).
5. After code edits that affect architecture, refresh the three doc surfaces + this skill if the process changed. Run `graphify update .` for code graph freshness (separate from these docs).

## PR policy for this skill’s output

- Docs-only PR is preferred.
- **Do not merge to `main` without explicit coordinator/user approval** when a sticky Sky soak or idle test is running — the production workflow rebuilds the VPS stack on every main push.

## Smoke checklist after a refresh

- [ ] README Architecture links resolve to `docs/architecture.md` / `.html` / sky-session-state.
- [ ] HTML opens offline (no external script/style hosts).
- [ ] Sequence diagram and Sky state diagram match current `sky-session-state.md`.
- [ ] Provider list matches `NewRegistryFromEnv` + compose defaults.
- [ ] VPS section marked verified date or **UNVERIFIED** if SSH was skipped.
