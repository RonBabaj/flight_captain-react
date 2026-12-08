# Graphify knowledge graph

The repo’s agent-facing knowledge graph lives in `graphify-out/` (`graph.json`,
`GRAPH_REPORT.md`, `manifest.json`, `graph.html`).

Agents should prefer `graphify query` / `path` / `explain` and the terse
`def` / `callers` / `callees` / `outline` commands over grepping when the graph
exists. See `.cursor/rules/graphify.mdc`.

## What is covered

- **Backend** (`backend/**/*.go`) — API (`server.go`), search providers (GF2,
  OTA scraper, registry), booking match, sessions, caches
- **Flight scraper** (`services/flight-scraper/**`) — Node server, sites (Kiwi,
  Skyscanner), sky governor / route cache, warm keepalive loop, CDP helpers
- **Frontend** (`frontend/src/**`, `App.tsx`) — pages, result cards, i18n/RTL,
  theme tokens, API clients
- **VPS / ops scripts** (`scripts/vps/**`) — X11 hold replay, chrome watchdog,
  ensure-* stack scripts (shell + Python)
- **CI / deploy** (`.github/workflows/*.yml`), `docker-compose.yml`, nginx <!-- pragma: allowlist secret -->
  configs (`.conf` mapped as text plus `docs/infra/*-nginx*.md` mirrors),
  Dockerfile content via `docs/infra/*-dockerfile.md` mirrors (extensionless
  `Dockerfile` files cannot be classified by graphify)
- **Docs / skills / rules** — `docs/*.md`, `.cursor/skills/**`, `.cursor/rules/*.mdc`
  (`.mdc` mapped as markdown). `docs/architecture-map.md` adds cross-language
  `references` edges (frontend ↔ backend ↔ scraper ↔ workflows)

## What is excluded (and why)

Configured in `.graphifyignore` (and default gitignore / noise pruning):

| Path / pattern | Why |
| --- | --- |
| `node_modules/`, `**/dist/`, `frontend/.expo/` | Dependencies / build output |
| `qa/.venv/` | Vendored Python env (also noise-pruned) |
| `package-lock.json`, `skills-lock.json` | Lockfile noise, not architecture |
| `qa/reports/` | Generated QA JSON dumps |
| `*.png` / favicon assets | Binary branding, no structural edges |
| `.env*` / `.env.example` | Secrets-adjacent |
| `backend/flightcaptainweb` | Compiled binary |
| `graphify-out/cache/`, dated `graphify-out/YYYY-MM-DD/` | Extract cache / backups |
| `.cursor/rules/graphify.mdc` | Graphify install artifact (tool skips it) |

Extensionless `Dockerfile` files stay unclassified by graphify; content is
indexed through `docs/infra/*-dockerfile.md` mirrors (update those when a
Dockerfile changes). Raw `.conf` is scanned, but empty-symbol nginx bodies are
also mirrored under `docs/infra/` for trustworthy query hits.

## Refresh after code changes

```bash
# Incremental AST re-extract (no API key / no LLM cost)
graphify update .

# After large deletes/refactors, or if the graph looks short:
graphify update . --force

# Optional: rename communities with an LLM backend (needs API key)
graphify label .
```

Project defaults for queries are in `.graphifyrc` (`query_budget`, `query_depth`,
language extension maps). Explicit CLI flags override them.

Semantic LLM extraction (`graphify extract .`) can add more INFERRED edges but
is optional; the architecture map + AST extractors already link the main
cross-service paths for agent queries.

## Verify

```bash
graphify query "sky governor route cache"
graphify query "X11 hold replay"
graphify query "GF2 SerpAPI fallback"
graphify query "siteStats OtaScraperProvider"
graphify query "warm keepalive startWarmLoop"
graphify query "deploy workflow" <!-- pragma: allowlist secret -->
graphify query "FlightResultCard"
graphify query "RTL LocaleProvider bidi"
graphify query "Kiwi scrapeKiwi"
graphify query "handleCreateSession API routes"
graphify path "frontend/src/api/search.ts::createSearchSession" "backend/server.go::handleCreateSession" --undirected
```

Coverage query log for this project: maintained under the Fly-Fix Skyscanner
search Project store as `docs/graphify-coverage.md`.
