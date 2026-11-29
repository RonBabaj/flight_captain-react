# Untangle: provider dropout and hidden multisite degradation

## Fixes (problems they solve)

### 1. Structured provider site stats instead of a process-global note string
`multisite` was writing Kiwi/Skyscanner outcomes into a process-global note string, then `SearchAll` copied that string into `ProviderSearchStats.note`. Keep the structured per-site outcome on the provider and publish it as `ProviderSearchStats.siteStats`.

- `backend/search/ota_scraper_provider.go` stored per-site outcome in `lastMultisiteSiteNote`
- `backend/search/registry.go` only saw a flattened string note
- frontend had to infer source degradation from an opaque message

### 2. Partial source failure is a warning, not a healthy success
When Kiwi returned results and Skyscanner failed, the aggregated `multisite` provider looked healthy because `results > 0` and `error == ""`. Treat mixed site outcomes as a warning state and show which source degraded.

- user sees "10 flights" and all are Kiwi/self-transfer without a prominent warning
- `SearchSourcesBanner` only warned on provider-level errors
- multisite success hid `skyscanner:0 (...)` inside `note`

### 3. Keep the explanation close to the source model
The banner should render provider/site status directly from typed data instead of parsing backend note conventions.

- `ProviderSearchStats.note` carried both GF2 empty hints and multisite site summaries
- frontend logic depended on string formats like `kiwi:10; skyscanner:0 (...)`
