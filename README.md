# My RSS Reader

Production RSS reader served by `rss-reader.service` from `/home/ubuntu/my-rss-reader`.

SQLite is the default storage backend. Database files and private backups live under `database_state/`; see [storage, migration, backup and rollback procedures](docs/sqlite-storage.md). Original JSON files are retained as migration sources.

## Directory layout

- `server.js`, `index.html`, `script.js`: application entry points.
- `src/`: source adapters and shared modules.
- `scripts/`: production service lifecycle hooks, including the graceful-stop script referenced by systemd.
- `public/`: compiled CSS and static assets.
- `test/`: maintained regression tests used by `npm test`.
- `test/fixtures/`: stable test inputs; generated fixtures belong under its ignored `generated/` directory.
- `tools/experiments/`: reusable experiments and diagnostic prototypes, never production entry points.
- `docs/`: architecture, audit, and implementation notes.
- `ops/backup/`: daily GitHub backup tooling.
- `ops/maintenance/`: safe maintenance utilities.
- `ops/systemd/`: restore snapshots of the production systemd service.

`database-state.json` durably stores lightweight Board updates until the next full database snapshot. Keep it and `database_state/` alongside `database.json` when backing up or restoring live state. The overlay manifest atomically references immutable per-key parts, so a small read-state update does not rewrite the cache-identity ledger.

Runtime databases, caches, environment files, and API keys remain local and are excluded from the public GitHub backup.

The private rolling online-AI usage report is refreshed every five minutes at `/home/ubuntu/script/logs/online-ai-usage-last-24h.log`. It contains only the last 24 hours and is intentionally excluded from the public backup.

Disposable work belongs in `/tmp`, not in the repository. Obsolete or uncertain files should be moved to the external cleanup quarantine documented in `ops/maintenance/` until they can be safely deleted. A regression test enforces the allowed top-level layout.

## Verification

```bash
npm test
```

The production service compiles Tailwind CSS before starting. After backend changes, restart it with:

```bash
sudo systemctl restart rss-reader
```

## Remote publisher verification

When OpenCLI is waiting for publisher verification, **Solve it here** opens
the reader's X11 desktop in the article modal. Use HTTPS through a reverse proxy
such as cloudflared that supports WebSocket upgrades, preserves the reader's
host, and forwards the HTTPS scheme. The remote view exposes the whole display
and starts with full keyboard and mouse control. Run it on a dedicated browser
desktop.

| Environment variable | Default and purpose |
| --- | --- |
| `RSS_LISTEN_HOST` | HTTP bind address. Unset or empty binds on all interfaces. Set to `127.0.0.1` when the reader is only reached through a cloudflared tunnel with service URL `http://127.0.0.1:<port>`. Accepts an IP address or hostname without spaces. Invalid values stop startup. |
| `RSS_REMOTE_VIEW` | Enabled. Set to `0` to disable remote connections. |
| `ADMIN_PASSWORD` | Required for sign-in. When unset, startup logs a warning and `POST /api/login` returns HTTP 503 with `{"code":"LOGIN_DISABLED"}`. |
| `RSS_SESSION_SECRET` | If unset, the reader reuses or generates `database_state/.session-secret` under the app root with mode `0600`. Password or secret changes invalidate signed sessions and trusted-device cookies. |
| `RSS_AUTH_LEGACY_COOKIE` | `off`. The explicit value `allow` accepts the forgeable `auth=true` cookie on ordinary reader routes when an admin password is configured, and logs a startup warning. Remote verification and session revocation always require a signed session. |
| `RSS_ALLOWED_ORIGINS` | Comma-separated additional origins allowed to request and redeem tickets or sign out. Same-origin requests are allowed by default. |
| `RSS_REMOTE_VIEW_TICKET_MS` | `30000`. Lifetime of a single-use ticket. |
| `RSS_REMOTE_VIEW_IDLE_MS` | `300000` (5 minutes). Disconnect after this long without keyboard, pointer movement or button changes, or clipboard activity. |
| `RSS_REMOTE_VIEW_MAX_MS` | `600000`. Maximum lifetime of a remote view. |
| `RSS_REMOTE_VIEW_VERIFICATION_MAX_MS` | `600000` (10 minutes). Maximum verification session lifetime from tab preparation, including viewer reconnects. |
| `RSS_REMOTE_VIEW_X11VNC` | `x11vnc` on PATH. The process uses `DISPLAY` (default `:0`) and `XAUTHORITY` (default `~/.Xauthority` when present). |

While a remote view is open, the reader raises the verification tab's Chromium
window with `xdotool` (optional; skipped when not installed) and runs
`xscreensaver-command -deactivate` every 30 seconds so a screensaver cannot
blank the view. Verification is only declared cleared after two consecutive
probes show a non-challenge page of the publisher, and only if a challenge was
seen in that tab or the view has been open for at least 20 seconds.

Sign in again after upgrading from the previous cookie format. Signed sessions
have a rolling 30-day expiration and an absolute limit of 90 days from sign-in.
The sidebar's **Sign out** action (`POST /api/logout`) revokes the current session.
**Sign out everywhere** (`POST /api/logout-everywhere`) invalidates all signed
sessions, including the current one. Both actions require a signed cookie and an
allowed `Origin`. Keep `database_state/.session-revocations.json` private and
persistent alongside the secret so sign-outs survive restarts. The reader writes
revocation state atomically with mode `0600`. If the file is corrupt or unreadable,
the reader logs an error, quarantines the file, and invalidates all signed sessions.

Successful sign-in also sets `rss_device`, a signed, one-year cookie scoped to
`/api/login` with `HttpOnly`, `SameSite=Lax`, and `Secure` over HTTPS. It survives
both sign-out actions. The password is still required. More than 20 failed
password checks in ten minutes pauses sign-in for clients without a valid device
cookie for ten minutes. Trusted devices can continue to try their password, subject
to both per-device and per-IP backoff. Login backoff groups IPv6 clients by `/64`.

## Server PDF downloads

The reader's PDF button queues a persistent job on the VPS and downloads the finished
file directly. Thread exports include all discovered pages (no 250-page cap), render
in small batches, and resume from the last completed batch after a restart or retry.
Closing the reader leaves the job running; the Pause button pauses it. Reopen the
thread and select Download PDF to retrieve the file or reconnect to its progress.
Unavailable pages stop generation rather than exposing an incomplete PDF as complete.

Private job checkpoints and completed files live under `article_cache/pdf/` and are
excluded from backups to the public repository. PDFs follow the ordinary cache's
14-day last-known-content retention. Articles in any Board folder or Read Later,
including deleted-source snapshots, archive post history, and PDFs, do not expire.
Moving between Board folders or into Read Later does not start an expiry clock.
Dedicated archives expire 14 days after removal from both Board and Read Later;
returning to either cancels the departure deadline. Unprotected deleted-source
snapshots expire 14 days after confirmation. Existing departed archives without a
recorded departure date get 14 days from migration. PDF generation fetches up to
10 pages concurrently and the reader polls live progress every two seconds.
Hourly housekeeping removes expired exports; expired downloads are
also rejected immediately. A finished PDF is a dated snapshot and is reused until
expiration. Use Regenerate PDF to fetch fresh thread pages and replace the stored
snapshot; temporary server response failures reconnect automatically.

Runtime requirements: `puppeteer-core` (installed by npm), Chromium (default
`/snap/bin/chromium`, overridable with `PDF_CHROMIUM_PATH`), and `qpdf` for merging
large exports without retaining the entire document in the Node heap.

`smart-state.json` durably stores frequent Smart status, analysis, and editorial updates until the next Smart corpus snapshot. Include it and `database_state/` with `smart-data.json` in backups and restores. Old single-file overlays remain readable. Before rolling back to code without keyed-overlay support, stop the service and run `node ops/maintenance/export-state-overlays.mjs` to materialize legacy overlays.

## Debugging slow articles

From the server checkout, pass the reader URL from the address bar or the original publisher URL. Quote the URL so the shell preserves the hash and query string.

```sh
npm run debug:article -- 'https://rss.cht.edu.vn/#category/Forum?article=https%3A%2F%2Fvoz.vn%2Ft%2Fexample.1303875' --since 24h
```

Add `--json` for machine-readable output. Each timeline shows the cache decision, queue and browser waits, reader attempts, extraction, and the final response. Browser reports add the time to DOM content and the first render frame when available. Background acquisitions appear alongside interactive requests for the same URL. An originating or shared request ID appears when one is known.

The server writes foreground traces and browser timings to `database_state/diagnostics/article-traces.jsonl`. Background traces go to `article-traces-background.jsonl` when an acquisition fails, encounters a publisher challenge, shares work with a foreground request, or takes at least five seconds. Set `RSS_ARTICLE_TRACE_BACKGROUND_SLOW_MS` on the server to change that threshold in milliseconds. Each file has one rotated copy and a 10 MiB limit per copy.

The CLI reads both rotations and groups VOZ traces by thread ID while showing the recorded page URLs. It reads the private host state snapshot, refreshed every 15 seconds, and falls back to the `rss-reader.service` journal when there is no matching server trace. Set `RSS_ARTICLE_DIAGNOSTICS_DIR` when running the CLI against a different checkout's diagnostics directory. Host state is available through the filesystem only.
