# Bets — v2

A cofounder operating system. Cloudflare Worker + D1, polling sync, mobile + desktop UI in one HTML file.

```
.
├── public/
│   └── index.html      ← frontend (mobile-first, desktop board on ≥1100px)
├── worker.js           ← Hono Worker, REST API
├── schema.sql          ← D1 schema
├── wrangler.toml       ← Worker + assets + D1 binding
├── package.json
└── README.md
```

## Architecture at a glance

- **One Worker** serves both the static frontend (via the `assets` binding) and the API (`/api/*`). Same origin, no CORS gymnastics.
- **D1** stores users, workspaces, members, invites, bets. Soft deletes on bets so the partner sees them on next poll.
- **Auth** is bearer-token via invite link — no email, no OAuth, no passwords. Owner creates workspace → gets token. Owner generates an invite link → cofounder claims it → gets their own token. Tokens live in `localStorage`.
- **Sync** is a 15s poll using `/api/changes?since=<timestamp>` for efficient deltas. Writes are optimistic locally and queued if the network drops. Queued writes flush on reconnect. Last-write-wins on conflicts (fine for two-person use).
- **Mobile UI** is a single-stage view with horizontal stage tabs, FAB capture, slide-up editor. **Desktop UI** is the six-column kanban with drag-and-drop. The breakpoint is 1100 px.

## Google auth setup

The app now uses Google-only sign-in. Create an OAuth client in Google Cloud Console:

- Application type: Web application
- Local redirect URI: `http://localhost:8787/api/auth/google/callback`
- Production redirect URI: `https://rai-bets.noor-rai-ca.workers.dev/api/auth/google/callback`

For local development, copy `.dev.vars.example` to `.dev.vars` and fill in:

```bash
GOOGLE_CLIENT_ID="..."
GOOGLE_CLIENT_SECRET="..."
TEST_USER_EMAILS="noor.rai.ca@gmail.com"
ACCESS_REQUEST_NOTIFY_EMAIL="noor.rai.ca@gmail.com"
```

For production, store the same values as Wrangler secrets:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put TEST_USER_EMAILS
npx wrangler secret put ACCESS_REQUEST_NOTIFY_EMAIL
```

Invite access requests are always stored in D1. To also send email notifications,
configure Resend:

```bash
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put EMAIL_FROM
```

## Deploy

You'll need a Cloudflare account and Node.js installed.

```bash
# 1. install
npm install

# 2. log in (one time)
npx wrangler login

# 3. create the D1 database
npm run db:create
# copy the printed database_id into wrangler.toml's d1_databases section

# 4. apply the schema to remote D1
npm run db:migrate:remote

# 4b. apply the Google auth migration to remote D1 if upgrading an existing DB
npx wrangler d1 execute rai-bets --file=migrations/0001_google_auth.sql --remote

# 5. deploy
npm run deploy
```

You'll get a `https://rai-bets.<your-subdomain>.workers.dev` URL. Open it, create the workspace, generate an invite link from Settings, send it to your cofounder.

### Custom domain (optional)

In `wrangler.toml`, uncomment and edit the `[[routes]]` block:

```toml
[[routes]]
pattern = "bets.rai.farm"
custom_domain = true
```

Add a CNAME for `bets` in your Cloudflare DNS pointing at the Worker (Cloudflare auto-handles this when `custom_domain = true` and the zone is in your account). Redeploy.

## Local development

```bash
# apply schema to local D1
npm run db:migrate:local

# run with live reload
npm run dev
# opens http://localhost:8787
```

`wrangler dev` simulates D1 locally with SQLite. Your local data lives in `.wrangler/state/`.

## Onboarding flow

1. **You** open the deployed URL → "New workspace" → enter "Rai" / "Noor" / "N" → you're in.
2. **Settings → Generate invite link** → copy the URL (`https://bets.rai.farm/?invite=<token>`).
3. Text it to Sonum.
4. **Sonum** opens the link on her phone → "Claim invite" tab is preselected → enter "Sonum" / "S" → she's in.

Invites expire after 7 days and are single-use. Generate a new one if it lapses.

## Customise

Open `public/index.html` and edit the constants near the top of the script block:

- `STAGES` — column names and order (need to also update `schema.sql` if you rename keys; you'd typically only add)
- `TAGS` / `TAG_NAMES` — venture/category tags (also add a `--<tag>` CSS variable for colour and a `.tag-<key>::before` rule)
- `POLL_INTERVAL_MS` — defaults to 15 000

Members and DRIs are populated from the database (whoever joins the workspace), not from a hardcoded list — so no code change needed when Sonum joins.

Fonts (`Geist`, `Geist Mono`, `Instrument Serif`) load from Google Fonts. Self-host them in `public/fonts/` if you want offline-first or to drop the third-party request.

## What I deliberately didn't build

- **Real-time updates over WebSocket.** A Durable Object as a workspace "room" with WS broadcasts is the natural v3. For two people, 15 s polling reads as live and avoids the complexity sink. The `/api/changes` endpoint is already shaped for it.
- **Account recovery / multi-device for one person.** If you sign out, you lose the token on that device. Generate a fresh invite for yourself or restore from an exported JSON backup. A "magic link to email" flow would solve this — Resend on Workers makes it small.
- **Per-card comments and activity log.** The schema has `created_by` and `updated_by` so you have audit data; surfacing it is a UI add when you want it.
- **Search.** With a few hundred bets, in-memory filter is plenty; if the archive grows, add an FTS5 virtual table in D1.
- **PWA install with a custom icon.** The meta tags are in place for "Add to Home Screen" on iOS; supplying icons and a `manifest.json` is the missing 5%. Worth doing once the design settles.

## Limits to be aware of

- **D1 free tier:** 5 GB, 5 M reads/day, 100 K writes/day. You will not come close.
- **Workers free tier:** 100 K requests/day. With 15 s polling and two active users, that's ~12 K req/day — comfortable.
- **Browser local cache:** ~5 MB per origin. ~10 K bets is the practical ceiling before you'd want pagination.

## Schema migrations later

`schema.sql` uses `CREATE TABLE IF NOT EXISTS`, so re-running it is safe. For destructive migrations (renaming columns, dropping tables), write incremental migration files and apply with `wrangler d1 execute --file=migrations/0002_xxx.sql --remote`.
