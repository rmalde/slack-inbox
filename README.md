# Slack Inbox

Slack, reshaped as an email-style inbox. No channels sidebar: every unread
**thread** is one row (a DM's main conversation is one row, and so are all of a channel's new posts). Read it,
reply, press **⌘⇧E**, it's gone. A new message in that thread brings it back.

A web app on Cloud Run, so it does not depend on a Mac being awake:

- **Server** (`server/`): one Node process. It receives Slack events over
  Socket Mode, keeps the inbox in Postgres and serves the UI and an HTTP API.
- **Web UI** (`src/`): React. Works in any browser and installs as a PWA on
  the phone (Share → Add to Home Screen). Web push and the app badge work there.
- **Mac app** (`electron/`): a thin Electron shell that loads the web app. It
  adds the dock badge, native notifications, the global menu shortcuts and the
  one-time Slack web sign-in.

It reads Slack with Ronak's user token (Secret Manager `slack-inbox-user-token`, the
same token as `~/.config/slack-user-token` and `~/tech/slack-send`). Replies
post as plain "Ronak" with no "Sent using" footer.

URL: https://slack-inbox-816940909309.us-west1.run.app (IAP, ronak@trajectory.ai only).

## What shows up

| Where | What becomes an inbox row |
|---|---|
| DMs / group DMs | every incoming message (bot-DM thread replies only if you're in the thread) |
| Channels | every new top-level post, collected into one row per channel |
| Channel threads | their own row: threads you started or replied in, threads on posts in the channel's pending update, anything that @mentions you |
| **Muted** channels | only messages that @mention you |

Rows are split into **For you** (DMs, mentions, your threads) and
**Channels** (everything else). Your own messages never create or unarchive a
row.

### Mutes

Slack only exposes mute settings to its own web client. Sign in to Slack once
from the Mac app (bottom of the list). The shell captures the web session and
hands it to the server, which then reads your mutes every 15 minutes and can
show image previews. **M** / **⌘⇧M** mutes and hides a conversation in Slack
itself too (DMs are also closed out of the sidebar). Without the web session
it is a local-only mute.

## Smart ordering (ported from Messages Inbox)

- **Time sensitive** (top section): Haiku judges each fresh incoming message
  (≤6h old) once: how many hours does this stay urgent? (0 = not). Urgent
  rows show "45m left" / "until 7:00 PM" and drop out when they expire, when
  you reply, or when a newer message supersedes them.
- **Priority queue** (For you / Channels): `typesafe/jev-router` makes A/B
  calls against a Slack rubric (blocked on Ronak → hiring → customers/investors
  → work threads → FYIs → social → bots). A one-time merge sort orders the
  backlog; after that each row with new activity binary-searches its slot.
- Both run on OpenRouter (Secret Manager `OPENROUTER_API_KEY`). Toggle in
  settings ("Smart ordering"); off = plain recency.

## Keys

`J`/`K` or arrows move · `⌘⇧E` archive (or unarchive in Archived) · `Z` undo ·
`R`/`Enter` reply · `U` mark unread · `⌘⇧A` (or `O`) open in the Slack app ·
`M` mute & hide · `⌘⇧L` copy link · `⌘⇧C` fix with agent (opens a new task in
the task system, prefilled with the thread and its link) · `⌥⌘⇧C` (Mac app)
open a prefilled Claude Code session instead · `/` filter · `⌘1`/`⌘2`
Inbox/Archived. In the composer `↵` sends, `⇧↵` newline, `Esc` returns to the
list. In a browser tab the ⌘⇧ shortcuts work while the page has focus, except
where the browser reserves one (Chrome keeps ⌘⇧A; use `O`).

## How it stays current

Push, not polling:

- **Slack → server**: the "Ronak CLI" Slack app (A0C2E9DM1E2) has Socket Mode
  on and subscribes, on Ronak's behalf, to `message.im`, `message.mpim`,
  `message.channels` and `message.groups`. Each event is ingested the moment
  it arrives. On every (re)connect the server catches up with one
  `search.messages` pass from its high-water mark. A 30-minute sweep backs
  this up in case Slack drops an event.
- **Server → clients**: Server-Sent Events (`/api/events`). Open views update
  in place, including the open thread.
- **Notifications**: DMs, mentions and threads you're in. A focused client
  gets an in-app or native notification. When no client is focused, the server
  sends a web push to every subscribed browser and phone.
- **Badge**: unread rows in For you (dock in the Mac app, app badge in the PWA).
- Archiving advances Slack's own read marker for that conversation (toggle in
  settings) as far as it can without hiding anything still in your inbox.

Without `SLACK_APP_TOKEN` the server falls back to a 30-second search poll.

## Data and API (for agents)

The inbox lives in Postgres (Cloud SQL `personal-tasks-postgres`, database
`slack_inbox`): `items` (one row per inbox row, JSON doc), `kv` (meta,
settings, mutes, threads you're in, ranking state, directory, Slack web
session), `push_subscriptions` and `archive_journal`. The server is the only
writer, so agents go through the API, not the database.

Every request passes IAP. Callers authenticate as an email in
`INBOX_ALLOWED_EMAILS` (Ronak, plus the service accounts agents use). Writes
need the header `x-inbox: 1`.

| Call | What |
|---|---|
| `GET /api/items?state=inbox\|archived\|all&section=you\|channel&limit=500` | rows, newest first: key, where, kind, section, archived, unread, mention, root and last message (plain text), permalink |
| `GET /api/items/:key` | one row |
| `GET /api/items/:key/messages` | the conversation behind a row |
| `POST /api/items/archive` `{keys}` | archive (≤500 keys); returns `{archived, missing}` |
| `POST /api/items/unarchive` `{keys}` | unarchive |
| `POST /api/items/send` `{key, text}` | reply in the row's thread or DM as Ronak |
| `POST /api/items/link` `{key}` | Slack deep link and permalink |

Keys look like `C123:1712345678.123456` (thread), `D123:dm` (DM) or
`C123:ch` (a channel's new posts).

From a terminal or an agent session, `scripts/inbox` wraps these calls:

```bash
scripts/inbox list --section you      # also --state archived|all, --limit N
scripts/inbox messages 'D123:dm'
scripts/inbox archive 'C123:1712345678.123456' 'D123:dm'
```

It signs a short-lived IAP JWT for the agent service account
(`INBOX_SA`, default `personal-tasks-owner@…`) with your gcloud login, which
needs Service Account Token Creator on that account. The JWT is cached in
`~/.cache/slack-inbox/` for an hour.

## Archive sync

The server is an enrolled archive-sync device of the personal task system
(`device-slack-cloud`, Ed25519 key in Secret Manager `slack-inbox-archive-device-key`).
Each archive or unarchive made here (UI or API) is signed and pushed at once.
While the Macs' Slack archive devices are still enrolled, a reconcile pass
every 2 minutes converges with them, so the old desktop app and this one
agree. Once those devices are revoked, the cloud is the only writer and the
timer stops.

## Run, deploy, install

```bash
npm install
npm run dev        # server (node --watch) + Vite, UI on :5173 proxying /api to :8080
npm test           # unit tests (PGlite for the Postgres store)
./scripts/deploy.sh  # Cloud Build image → Cloud Run (manual scaling, one instance)
npm run make-app   # installs /Applications/Slack Inbox.app (the Mac shell)
```

**Merging to `main` deploys it.** A Cloud Run job (`slack-inbox-deployer`, set up
by `scripts/setup-auto-deploy.sh`) looks for a new commit every 5 minutes, then
tests, builds and ships it. Each commit is tried once; if its build fails, push a
fix. Run `scripts/deploy.sh` only to change the service's settings or secrets.

Local dev needs `DATABASE_URL` and `INBOX_DEV_NO_AUTH=1`; the server reads the
Slack token from `~/.config/slack-user-token` when `SLACK_USER_TOKEN` is unset.

The installed Mac app is a stable Electron bundle whose code is a bootstrap:
each launch it `git pull`s `~/tech/slack-inbox` and runs `electron/main.js`,
which opens the hosted URL. Override the URL with `INBOX_URL` or
`~/.config/slack-inbox/url`.

## Layout

```
server/
  index.js            HTTP routes, SSE, notifications, timers
  lib/auth.js         IAP JWT check, email allowlist, origin + write header
  lib/socket-mode.js  Slack Socket Mode client
  lib/sync.js         event + search ingestion, inbox rules, thread loading
  lib/store.js        archive/unread semantics (in memory)
  lib/pgstore.js      Postgres persistence (diff flush)
  lib/archive-device.js  signed archive sync with the task system
  lib/push.js         web push (VAPID)
  lib/directory.js    users + conversations cache
  lib/websession.js   Slack web session → mutes, emoji, private images
  lib/brain.js, ai.js smart ordering
src/
  App.jsx             state, keyboard, archive/undo, phone layout
  lib/api.js          fetch + SSE client (window.api)
  components/         InboxList, Reader, Avatar, Icons
public/sw.js          service worker: saved copy of the app, push, badge, notification clicks
electron/
  main.js             thin shell: window, menu, badge, notifications
  lib/slack-signin.js Slack web sign-in for the mute session
```
