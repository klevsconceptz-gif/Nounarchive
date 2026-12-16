# Nounarchive

**GitHub deployment with functional admin:** [Admin deployment walkthrough](cloudflare/GITHUB-ADMIN-DEPLOYMENT.md).

**GitHub + Cloudflare quick start:** [Deployment checklist](DEPLOYMENT.md).

**Cloudflare deployment:** See [Workers & Pages deployment guide](cloudflare/DEPLOYMENT.md). Both edge targets use Workers KV for refreshed news/resources and D1 for posts/admin data; the Node/SQLite instructions below apply only to conventional server hosting.

Nounarchive combines daily NOUN updates and local student tools with a searchable Cloudflare D1 mirror of public pages and a private R2-backed collection of course materials and past-question files from BBCNOUN, NOUN Update and Puredu. Original URLs stay internal and are never public navigation.

## Run

Requires Node.js 22.22.3 or newer (CI uses 22.22.3).

```sh
npm ci
npm test
npm start
```

Open port 3000. `PORT` overrides it; server binds to `0.0.0.0`. No API keys or browser-side external requests are needed.

## Updates and persistence

The Node server checks news and resource sources on startup and every 24 hours, concurrently with per-request timeouts and response-size limits. It merges by canonical source URL and never removes existing articles on failure. The browser reloads the index every minute. No public ingestion endpoint is exposed.

Mount a persistent disk at `data/` in production. The app stores articles, source status and admin posts in `data/nounarchive.sqlite` (gitignored). Existing `archive.json` and `posts.json` files are imported once on first database initialization. Run a **single always-on instance**: an ephemeral/serverless host will not reliably execute timers or retain the archive. On restart the saved archive is loaded from SQLite. `DISABLE_SYNC=1` disables network ingestion for offline UI development. Use HTTPS at the hosting proxy.

## Source adapters and limitations

- BBCNOUN: public `/feed/` RSS.
- Puredu: public homepage article headings with `/post/` links.
- NOUN Update: public `/news/` listing. Its homepage loads news dynamically and `/feed/` returns 404; this adapter requires live-host verification and may need updating if news is client-rendered. A missing/changed listing is reported as a source error, never as a successful empty feed.

This environment restricts direct outbound connections to these domains, so fully live ingestion could not be validated here. Provider status is kept for operational diagnostics; visitor pages do not show source-health banners. No bypass of access restrictions, login, or anti-bot measures is attempted.

`data/seed.json` contains a **labeled initial snapshot** of fourteen headlines and source links reviewed on 2026-11-03, with concise paraphrased excerpts. It contains no NOUN Update news records because that listing has not been verified. This is not a full historical import. The collectors track recent publicly listed articles on subsequent runs; articles no longer in a source listing remain in the archive. Undated HTML items are explicitly labeled as such. Seeded publication dates use the calendar dates shown at source. Snapshot status is not a live-sync claim.

## Interface

Search headlines and summaries, filter by category, sort, paginate and save bookmarks in the current browser. News opens on same-origin Nounarchive story pages; resource cards open local tools. Source URLs remain metadata, not visitor links. Bookmarks do not sync across devices.

## Full local content mirror (Cloudflare Worker/Pages)

The Cloudflare build discovers same-host HTTPS pages through sitemaps, robots.txt, and internal links; it stores searchable extracted page text and metadata in D1. Questions, course materials, past papers, resource pages, and public results notices are surfaced only when found in the configured public-site mirror. For supported public files it extracts text from PDFs with embedded text, DOCX/PPTX/XLSX, ODT/ODS, EPUB, RTF, CSV, and TXT, then stores the original file in the private `nounarchive` R2 bucket for local download. Image-only scans are not OCRed. Text extraction is limited to files up to 12 MB; larger supported files may still be stored and downloaded without full-text indexing. Valid `Content-Length` files can be streamed up to 100 MB; files without a valid length are capped at 20 MB. `/mirror.html` ranks results by title, filename, metadata, and indexed page/file text, and shows an extractive response with local supporting records. When no document matches, it offers local workspaces instead of inventing an answer. Original provider URLs stay internal and are omitted from public APIs, page content, and the public `resources.json`; visitor links and downloads stay on Nounarchive. The crawler does not follow external file hosts, authentication routes, or direct student-result checkers. Public result announcement/schedule pages and text-readable notice files may be indexed only after screening. Result-labelled files without readable text or containing identifiable student-result rows are skipped; unscannable result files and graduation/malpractice lists are rejected. First-time ingestion is incremental (up to 16 sitemaps, 60 pages, and 24 files per provider per scheduled run) and continues from its D1 queue; up to four stored files per provider are rechecked in a daily rotation.

The current Wrangler files contain the `CONTENT` binding, but the selected R2 bucket still must be created in the Cloudflare account before deployment. The Node/SQLite server can search its local news snapshot and resource catalogue without external navigation; full document-text indexing and R2-backed local file downloads are Cloudflare-specific. Node snapshot results do not imply that the full public-site mirror has been crawled.

## Private student-level results

Personal student results are not fetched from login or result-checker portals. An authorized administrator can import an authorized CSV or JSON export through `/admin.html` once it is supplied. The server encrypts each record with AES-GCM before writing to D1; list/read/delete routes require the existing authenticated admin session. Identifiable records are not included in public search, archive APIs, or the public content mirror. Configure a 32-byte key generated by `npm run results:key` as the production secret `STUDENT_RESULTS_ENCRYPTION_KEY` and preserve a secure backup—losing it makes imported records unreadable. No results export has been supplied yet, so the private table is empty until an authorized file is imported.

## Tests

`npm test` tests feed parsing, HTML extraction/deduplication, URL safety, incremental sitemap crawling, R2 file storage/downloads, private result encryption/API authorization, and frontend interactions. For production, verify live adapter output and monitor the mirror queue when publishers change layouts. No authentication, anti-bot, or paywall bypass is included.

## Admin panel and original posts

Visit `/admin.html` directly. Admin access is **disabled until configured**. On the server, run:

```sh
npm run admin:setup
# Enter and confirm a strong password (at least 12 characters), then restart npm start.
```

Alternatively, supply `ADMIN_PASSWORD` through the host's secret environment settings; it takes precedence over the local credential file. Do not commit secrets or paste them into chat. To reset a file-based password, run `npm run admin:setup -- --reset` and restart. Admin setup stores only a salted scrypt hash in the ignored `data/admin-credential.json` file. Changing credentials requires restarting the process and invalidates existing sessions.

The panel supports creating/editing posts, optional summaries, categories, drafts, plain-text previews, publication, unpublishing and permanent deletion. Published updates join the public feed under the Nounarchive source and link to a full article page. Drafts are excluded from public APIs, including direct article URLs. Text is rendered without HTML execution. Bookmarks are device-local and do not preserve deleted posts.

Authentication uses HTTP-only, SameSite=Strict cookies, eight-hour in-memory sessions, CSRF tokens for mutations and login throttling (five failures per remote address per 15 minutes). Cookies are Secure when accessed over HTTPS; configure a trusted HTTPS reverse proxy that overwrites `X-Forwarded-Proto` and do not expose the backend directly. There is one admin role, not multi-user accounts. Sessions expire on server restart. Login throttling uses socket IP, so users behind a single proxy share a rate limit.

Mount all of `data/` on persistent storage, including `nounarchive.sqlite` and credentials. SQLite writes use transactions and WAL journaling; admin mutations are serialized in one server process. Continue using a single instance; multiple replicas require a shared database/session store. Back up this directory securely. Admin posts are kept separate from imported data so feed refreshes cannot overwrite them. These records are intentionally not tracked by Git.

## Publication-style homepage

The public homepage uses a familiar editorial hierarchy—a lead story, chronological headline list, dates, categories, short summaries and internal read-more pages—while keeping Nounarchive's own visual identity. Search, bookmarks and direct admin access remain available; source URLs are not rendered as public links or health labels.

Reading time appears only when provided in imported listing metadata (including the initial Puredu snapshot), or is estimated from the complete text of an original admin post at 200 words/minute. External article reading time is not guessed from a short excerpt. Undated source listings remain labeled as date unavailable. The featured story is the newest dated article available in the archive, not a claim that a source has just been synced.


## Local SQLite storage (Node server only)

Runtime dependencies are installed and locked in `package-lock.json`. Node's built-in `node:sqlite` supplies transactional local storage (it emits an experimental warning on Node 22); `dotenv` loads optional local environment settings. Existing Express, feed-parser and UI-test dependencies remain installed. Use Node 22.22.3+. No third-party native SQLite addon or C++ build toolchain is required.

```sh
npm ci
cp .env.example .env  # optional; keep secrets out of Git
npm run db:init
npm start
```

`db:init` creates indexed `articles` and `posts` tables, archive metadata and a migration ledger. It imports legacy JSON files once, or uses the bundled snapshot when there is no legacy archive. It never reimports over subsequent edits or deleted posts. Database initialization also runs automatically on server startup. Invalid legacy JSON causes initialization to fail rather than silently discard data. `/api/health` checks a database query.

Set `DATABASE_PATH` to a persistent, non-public file path; the default is `data/nounarchive.sqlite`. The directory must be writable by the application. Keep a single application instance because feed/admin read caches and sessions are process-local. This section applies only to the traditional Node server; Cloudflare Worker and Pages use the `kv` binding for refreshed news/resources and the `DB` D1 binding for editorial/admin records.

Create a consistent online backup with:

```sh
npm run db:backup -- data/backups/archive.sqlite
```

Treat backups as private: they contain drafts. To restore, stop the server, preserve a backup of the current database, remove its old WAL/SHM sidecars, and replace the database file with the backup before restarting. Do not copy only the main live SQLite file while writes are in progress; use the backup command. Database files and backups are excluded from Git. Recreated development workspaces can regenerate the seed database; production must retain its persistent volume and backups.


## Editorial UI and resource directory

The public site, admin workspace and original article pages share a restrained editorial theme in `public/editorial.css`, using local serif/sans-serif stacks (no external font service). The admin login page intentionally omits server setup instructions; operational setup remains documented here and in the deployment guides.

`/resources.html` is a searchable directory of 70 local tools and student resources collected from the configured provider listings. Each card opens a same-origin `/tool.html` workspace, never an external destination. The local utilities include a weighted CGPA/result calculator, semester budget estimator, timetable and calendar, study planner, practice-question notebook, application checklist, opportunity tracker, project-outline generator, text-overlap checker, glossary, and in-browser image resizer. The tools do not claim to log in to student accounts or retrieve private official records; personal entries are saved in the visitor's browser. The public resource JSON contains local titles, descriptions, and tool IDs only; internal collector metadata is kept in the server-side seed/database.

Resource listings are checked daily alongside headline feeds. Newly discovered services are routed to local tool workspaces rather than external destinations. News-feed cards remain concise internal summaries, while the Cloudflare content mirror separately indexes same-host page text and supported study files through `/mirror.html`; original URLs are never shown as visitor links.

## Admin password recovery

The admin sign-in screen includes an owner-assisted **Reset password** flow with expiring, single-use tokens, persistent password updates, rate limiting and session revocation. It does not send recovery email or expose an unauthenticated token-generation endpoint. See [ADMIN-RECOVERY.md](ADMIN-RECOVERY.md) for deployment, the `admin:recovery-token` command, and secure Worker/Pages/Node setup.

## Daily news and resource imports

The Node server imports headlines, short summaries, and resource listings on startup and every 24 hours while running, unless `DISABLE_SYNC=1`. The complete Cloudflare Worker uses the `0 0 * * *` UTC Cron Trigger to update KV and mirror to D1 when available. Pages requires the separate `nounarchive-scheduler` Worker to use the same D1 database and KV namespace; Pages Functions alone do not execute cron jobs. Deploy only one collector for a production database and KV namespace to avoid redundant requests.

For an immediate local SQLite refresh, run `npm run news:sync`. It now refreshes both news and resource listings, records each provider check, and exits nonzero if any source fails. Existing items and successful timestamps are retained when a source is unavailable. This local command does not update production Cloudflare KV or D1. Browsers read the archive API independently of upstream refresh timing. Imported headlines open internal summary pages; source URLs stay in stored metadata and are never used as browser navigation targets.

A passing build does not establish that production feeds are reachable or that the deployed Cron Trigger has run. Verify the daily status timestamps in `/api/archive`, `/api/resources`, or Cloudflare logs after deployment.
