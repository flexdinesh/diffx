# System design

diffx collects Git changes at the producer and pushes complete observations
to a server. The server validates and stores those observations, then serves
them through REST, MCP and a web dashboard. Queries read stored state; they never
ask a producer to inspect a checkout.

This document records the implemented design and its decisions. See
[architecture.md](architecture.md) for package boundaries,
[the user docs](../docs-website/src/pages/usage.md) for commands and [the OpenAPI contract](../packages/api/openapi.yaml)
for transport details.

## Terminology and ownership

| Term                | Meaning and responsibility                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Producer            | Code with access to a checkout or supplied patch. Collects data, attaches provenance and submits it.                                                                                    |
| Collector           | The shared Git-aware collection pipeline used by manual CLI commands and agent hooks.                                                                                                   |
| Plugin / agent hook | An event-triggered producer. Can invoke the CLI or implement the ingestion contract directly.                                                                                           |
| Server              | Foreground process owning application processing, storage, REST, MCP and web assets: local SQLite, or the server's shared Postgres. Remote composition also owns admission and workers. |
| Observation         | An immutable snapshot: original metadata, diff scopes, patches and available file contents.                                                                                             |
| Submission          | One collection's provenance and retry identity; may associate with an existing matching observation.                                                                                    |
| Agent session       | Harness, session ID and optional mutable name associated with submissions; does not establish authorship.                                                                               |
| Context             | The server-assigned address for reviewing an observation, including its review state.                                                                                                   |
| Source              | A producer installation or explicitly identified container. Distinct from a repository, branch or hostname.                                                                             |
| Checkout            | A source-specific Git working directory or linked worktree. Owned by the producer.                                                                                                      |
| Account / owner     | The server-established identity that owns stored observations and review state.                                                                                                         |

The CLI owns argument parsing, collection, transport and local lifecycle
bootstrap. The server owns the catalog and its interpretation. The CLI does not
register paths for later server collection or maintain its own catalog.

## Processes and deployment

The application core has two compositions. See [architecture.md](architecture.md)
for contracts, durability rules and migration details.

`diffx [PATH]` opens the desktop client by default and returns after desktop
acceptance. Its matching CLI owns a socket-only server, with an optional viewer
when `--port` is explicit. `--browser` opens a foreground browser viewer;
`--no-browser` serves that viewer without opening a client; `--headless` stays
foreground with only the socket. Failure before desktop acceptance falls back to
a foreground browser viewer; later failures remain in desktop. The server serves
UI/REST/MCP immediately, then collects its selected checkout, or discovers and
collects the checkouts under its paths, and ingests directly in a background task. Discovery feeds four workers as checkouts are found; a serial
publisher ingests each completed checkout immediately, so its snapshot becomes queryable
while slower checkouts continue. Publication commits and emits the existing
ingestion event for each observation. The UI opens available snapshots and shows
loading feedback only for missing data; failures remain visible with Retry.
Omitted paths mean the current directory. A bare or positional path inside a
checkout selects only that checkout; `--scan-worktrees` adds its repository's
other registered worktrees, and `--scan-depth` is rejected because a checkout
has no directory search. `--path` (repeatable) and a positional directory
outside a repository discover checkouts and all their worktrees, with
`--scan-depth` (default 8) bounding the search. The scope is decided at startup
and every later sync reuses it. Every path must be an existing directory; missing paths fail before serving. Captured snapshots remain fixed after edits and branch switches until the
user requests collection by loading a live URL or pressing Sync, which discovers
the paths again and ingests a new snapshot of every checkout in scope; nothing watches Git.
Piped input is validated and collected once before serving.
The home-directory database survives process termination, but each process
serves only the checkouts it discovered (every branch and earlier run of them)
or its own piped capture, so other checkouts' history reappears only when reopened.
Only one local process owns the database. Desktop focuses the same target and
confirms a changed target; cancelling preserves the session. A compatible scope
can attach without owning the server. Other foreground scopes require graceful
replacement through the owner-only socket; noninteractive callers use `--replace`.
There is no collector daemon.

`diffx remote [PATH]` serves the same personal SQLite/checkout composition over
pinned TLS, default `:7981`, in the foreground. `--listen` chooses the bind
address; `--advertise HOST:PORT` chooses the invitation address. Wildcard binds
prefer the SSH session server IP, otherwise list non-loopback candidates without
external discovery. It shares local runtime/database ownership and never silently
promotes an existing local process. It prints `diffx connect diffx1_…` invitations
that expire after ten minutes and can be consumed once. `diffx remote pair`
rotates an unused invitation through the owner-only socket. Cached credentials
allow reconnect for that server run; restart requires pairing again.
`diffx remote status` retains its distributed destination meaning;
`diffx remote -- status` serves a directory named `status`.

`diffx sync` collects the selected checkout once,
saves immutable pending payloads, and submits them over authenticated HTTP.
The remote server binary owns durable queue admission, the ingestion worker, shared
application services and persistent storage. Sync waits for committed results.
Plugins schedule finite remote-only collection of the triggering checkout with
harness metadata. `diffx remote status` verifies the destination and credential
and reports hook deliveries still waiting, since hooks never write to the agent
conversation.

`diffx-server` runs directly or as the same binary inside a container. It resolves
deployment config without reading or writing personal CLI settings. Container
defaults come from env vars; all state, including credential hashes, lives in the
Postgres database named by `DIFFX_SERVER_DATABASE_URL`.
The checked-in Compose file runs a bundled Postgres on a named volume and
publishes HTTP on host loopback; stopping or recreating containers preserves
data. Server processes keep no local state, so several replicas may share one
database. Each replica holds one extra session that `LISTEN`s for other
replicas' commits, so the database URL must reach Postgres directly or through
a session-mode pooler; transaction-mode PgBouncer drops notifications.

Both modes use identical collection, validation, identity, ingestion, catalog
and review operations. Their lifecycle and submission delivery differ.

## Desktop client

`diffx-desktop` is the default personal client. Its independent MyGo host
embeds the shared React review app and proxies public REST/SSE through native
Unix, pinned TLS or SSH-forwarded loopback connections on one stable loopback
webview origin. `diffx connect STRING` and `diffx connect ssh://HOST` default to
desktop; browser, no-browser and JSON variants stay foreground through a filtered
loopback gateway. TLS credentials remain native and never enter React or URLs.
The narrow typed bridge owns launch,
folder dialogs, retry and explicit scope replacement; review semantics stay in
the server. A matching bundled CLI implements `packages/localprotocol`.
Attachment never transfers ownership; shutdown cancels only an owned server.
Browser coexistence, PATH/stdin and persistent server comments/review marks
retain their existing contracts. Desktop starts fresh with web preferences,
without migrating former native settings. Browser-only PWA activation stays in
the browser entry. See [desktop-webview.md](desktop-webview.md).

## Request and response flows

### Collect and ingest

Collection resolves the baseline and all supported comparison scopes together with
full-content identity and bounded immutable previews. It never fetches refs.
Sync and hook collection select one checkout, resolving nested paths to its
root; their other registered worktrees are not collected. A local process
started on one checkout path collects that checkout the same way unless
`--scan-worktrees` is given. Otherwise local collection
resolves each path inside a repository to its root, otherwise walks up to the
scan depth, stopping at repositories and skipping hidden, `node_modules` and
`vendor` directories, then collects every registered worktree of each repository
found, at most 256 checkouts from 4096 directories. Each checkout gets its own
submission ID. Explicit `--branch` recovery remains available for remote collection.

A checkout with a resolved branch baseline captures five scopes atomically:

| Scope         | Captured endpoints         | UI label               |
| ------------- | -------------------------- | ---------------------- |
| `all`         | Merge base to working tree | Combined               |
| `committed`   | Merge base to HEAD         | Branch changes         |
| `uncommitted` | HEAD to working tree       | Uncommitted / All      |
| `staged`      | HEAD to index              | Uncommitted / Staged   |
| `unstaged`    | Index to working tree      | Uncommitted / Unstaged |

HEAD-only collection retains `all`, `staged`, and `unstaged`; its `all` means
Uncommitted. Object-only branch recovery and piped patches retain only `all`,
meaning Branch changes and supplied patch respectively. Every new manifest
declares `comparisonKind`; old manifests receive a read-time interpretation
without changing stored data. Unsupported scopes are unavailable, not empty.

Collection with a resolved branch baseline (checkouts, object-only branch
collection and GitHub pull requests) also captures the branch's
`merge-base..HEAD` commits in the same observation and request. At most the 100
newest (`review.MaxCommits`) are kept, oldest first, ending at the captured
HEAD; `commitsTotal` counts the whole range and the rest are reported omitted.
Each commit records its OID, parents, `git patch-id --stable` (absent for merges
and oversized patches), subject, plain-text body (bounded to 64 KiB), author name
without email, and authored and committed times. A non-merge commit carries its
own diff against its first parent (a root commit against the empty tree), stored
with mode `commit` and previews like a scope; merge commits have no diff.
HEAD-only collection, piped patches and a branch without commits capture none.
`commit` is not a review scope: comments and reviewed marks never target it,
and catalog change counts and scope summaries exclude commit diffs.

Previews are bounded per file and per scope or commit first: a patch over 1 MiB,
or full contents over 1 MiB on either side, are omitted with an explicit
message, and files after the first 1000 of a diff are listed without previews.
Because an observation is one ingestion request and one transaction, a total
limit keeps its encoded JSON within the 64 MiB request limit with 1 MiB of
headroom. Collection captures comparison scope patches, then commit patches,
then scope full contents, then commit full contents, so commits never cost a
comparison its patches and full-file views degrade before files lose their
patch. Each pass splits the remaining total equally between its diffs in rounds,
in file order, skipping a file that does not fit. No diff can consume another's
share, and a share a diff does not need goes to the others. Full-content
identity remains independent of preview truncation.

Git reads use collection-scoped batches for immutable commit snapshots, patches
and blobs. Each file keeps its own preview limit even when several files share
one process. Oversized previews are discarded while the remaining stream is
drained; malformed or incomplete batches fail collection. Raw modes and object
IDs provide submodule checks without per-file tree queries. A 16 MiB blob cache
is discarded with the collection. The 30-second checkout budget, 20-second Git
command budget, four-process admission and fresh final consistency checks still
bound collection. Only completed checkout observations are published.

Failed producer collections retain a private diagnostic report under the
configuration's state directory (`diagnostics/`). Reports describe stages,
workload, queue waits, command timings and typed outcomes; primary failures and
cancellation/cleanup errors are separate. They contain no patches, file contents,
raw arguments, environment or credentials, and repository identifiers receive
report-local pseudonyms. At most five schema-1 JSON reports of 1 MiB each are
retained. `--debug` also saves successful collections. Failure responses carry
an opaque diagnostic ID; `diffx diagnostics export` copies the report to a new
private file for explicit sharing. Export never triggers collection. Failure to
save diagnostics does not change collection's result or retry identity.

Local composition calls `contextservice.Ingest` directly as each checkout finishes
collection. Discovery feeds up to four concurrent Git reads, while one serial
publisher commits their completed requests. A slow checkout does not hold already
collected snapshots; a failed checkout never publishes an empty result. Cancellation or a fatal publication
failure cancels and joins the workers. The collection HTTP response still reports
the complete batch and its checkout failures after every worker finishes.
Remote collectors POST to `/api/v2/ingestion-jobs`, receiving 202 with a durable
job/status URL.
Acceptance records owner, payload hash, submission identity and arrival sequence
atomically. A leased worker calls the same ingestion operation. The observation,
scopes, session associations, retry identity and stream head commit atomically.
Then the worker acknowledges the job.

Clients poll owner-scoped status; succeeded includes the context ID.
Transient ingestion notifications remain hints; clients reload durable catalog
state after reconnecting. Queue workers may execute out of order, but stream
freshness follows collection time and acceptance sequence.

### GitHub pull requests

Live testing against a real GitHub App is pending; see
[github-live-testing.md](github-live-testing.md).

The remote server optionally integrates a GitHub App, enabled only when every
`DIFFX_SERVER_GITHUB_*` setting is present; secrets come from the environment
only. Remote bootstrap reports it as `githubEnabled`; Settings › GitHub and
the Review bench's follow-repositories guidance and the branch combobox's pull
request group depend on it. Local composition has
no GitHub routes and its bootstrap no such field.

Access is the intersection of the GitHub user and the app installation. An
account connects GitHub in Settings through the app's OAuth web flow; the
authorization state is bound to the starting account and consumed once, and the
callback, a cross-site top-level navigation, completes only for that account's
session. User access and refresh tokens are sealed with AES-GCM under
`DIFFX_SERVER_GITHUB_TOKEN_KEY`, bound to the account. An account may follow
only repositories GitHub lists for that user's installations. Listing,
following, Resync and startup reconciliation recheck access; delivery to a
follower rechecks it when its last verification is older than eight hours.
Lost access, uninstalls, removed repositories, revoked authorizations and
rejected refreshes mark follows lost; lost follows receive nothing until access
is verified again. GitHub management routes need a browser session and CSRF
token, like account management, because they handle GitHub credentials.
A repository may turn pull requests off on GitHub, which then answers 404 for
its pull requests while the repository stays readable. The repository listing's
`has_pull_requests` (absent means on) marks it, and Settings shows it;
following still works, so pull requests appear once turned on. Following, Resync
and startup reconciliation skip listing such a repository and treat a 404 list
as no open pull requests, never as a failure; known-open pull requests are
still refreshed, and their leases record them closed.

Webhooks arrive at `POST /api/v2/github/webhooks`, authenticated only by the
`X-Hub-Signature-256` HMAC, verified before parsing. Every rejected signature
logs the event name and delivery ID (bounded, never the signature), because a
mismatched webhook secret otherwise fails every delivery silently. A delivery ID is recorded
only after its effects apply, and recorded IDs are acknowledged without effect,
so GitHub redeliveries are safe; every effect is idempotent. Pull request events
for actively followed repositories coalesce into one refresh intent per pull
request by advancing its generation. Deduplication is at-least-once: replicas
racing on one delivery may both apply it, which is harmless because refresh
intent coalesces. GitHub never retries failed deliveries, so
the server reconciles once at startup and on Settings Resync: it requests
refreshes for every open pull request of each followed repository and for
previously open ones missing from GitHub's list, which closed without a
delivery. Resync's run identity makes the resulting submissions fresh, extending
retention of pull requests idle since their last change; startup
reconciliation and webhooks do not. Startup reconciliation holds a Postgres
session advisory lock, so one replica reconciles at a time and replicas
starting meanwhile skip theirs. There is no periodic poll.

Pull request history is durable, unlike snapshots. Each read of a followed
repository's pull request from GitHub records its repository, number, title,
URL, author, draft flag, state and created, merged, closed and update times in
`github_pull_request_history`: the refresh lease (webhooks), every open-list
read during reconciliation, and on follow and Resync a backfill of pull
requests closed in the last 30 days. Rows are repository facts shared by every
follower; a read never replaces a row GitHub updated later. `GET
/api/v2/github/history?since=&until=` (browser session) returns the account's
GitHub user's pull requests opened or merged in the range within its active
follows, newest event first, one page at a time (`limit` 1–500, default 200;
`cursor` continues with the opaque `nextCursor`, a keyset on the event time in
microseconds, repository and number). `repo`, `activity` (opened, merged) and
`state` (open, draft, closed, merged; current state) filter the page; totals,
per-repository counts and per-state counts always cover the whole range.
`GET /api/v2/github/history/overview?edges=…` aggregates the same pull requests
over 1–120 client-chosen bins (the browser's local hours, days or weeks, so
daylight saving shifts stay client-side): per-bin opened and merged, per
repository opened, merged, still open, median open-to-merge time and per-bin
merges, an overall median, and the oldest 50 still-open pull requests, over at
most the newest 20,000 rows. Both ranges span at most 366 days and start no
earlier than retained history; one ending before it is refused. History is pruned hourly once a pull
request's last event is older than `app_settings.history_retention_days`
(30–365, default 30), which admins set in the console.

`diffx-fetcher` runs in its own container and turns refresh intent into
snapshots. It leases one pull request at a time from the server's internal
listener (`DIFFX_SERVER_INTERNAL_PORT`, default 7979, never published),
authenticated by `DIFFX_SERVER_FETCHER_SECRET`; the public listener does not
serve the protocol. Leasing reads the pull request with the app's installation
credentials and hands out a token narrowed to that repository with
`contents:read`; the fetcher never holds the app key, a user token or an
account. A deleted pull request is recorded closed and a repository without
active followers completes without a fetch. The fetcher keeps a partial-clone
mirror per repository, fetches the leased head from `refs/pull/N/head` and
the leased base by its commit, because GitHub freezes a closed pull request's
base while its branch moves on, and collects the branch comparison offline.
Changed-file blobs are fetched by ID without negotiation, because GitHub omits
wanted objects reachable from commits the mirror already has. A result is accepted only for the current lease
token and only if it captures the leased head and base commits; failures retry
with exponential backoff capped at an hour, and an expired lease is reclaimable.

The server, not the fetcher, authors the observation: the `github` source and
trigger, the repository key shared with HTTPS checkouts of the same remote, a
checkout and branch identity per pull request, the pull request URL as root,
`PR #N` as worktree, the head branch, GitHub's update time as collection and
activity time, and the `pullRequest` metadata. Its submission ID hashes that
payload and any Resync run, so refetching an unchanged pull request replays and
a push, edit or state change is a fresh observation in the same stream. Every
follower with verified access is admitted in one transaction with completing
the lease; a refresh requested during the lease stays pending.

#### Public pull requests

Anyone, signed in or not, can open a read-only preview of a public GitHub pull
request at `/{owner}/{repo}/pull/{number}`, the github.com path on the diffx
host, because a shared link should show the diff before asking for an account.
Previews need the GitHub integration, `DIFFX_SERVER_GITHUB_PUBLIC_INSTALLATION_ID`
naming an installation whose token reads public repositories, and, for
anonymous readers, the console's "Public pull requests" setting
(`app_settings`, default off). Signed-in accounts, by browser session or API
token, may always preview: they already use the server, and the setting
guards it from anonymous load. Bootstrap reports `publicPullRequests` per
principal when these hold; otherwise every public route is not found. Local
composition has none of this.

Snapshots belong to the reserved owner `github-public`: a `users` row without
an account, so it never signs in, is never listed and is never notified. One
snapshot per pull request head serves every reader. Its comments capability is
disabled, and the public routes expose only reads of its contexts (metadata,
session, diffs, file patches and contents, commits) under
`/api/v2/public/contexts/`. Comments, marks, events, MCP and deletion have no
public route, and account contexts are not found there.

`PUT /api/v2/public/pull-requests/{owner}/{repo}/{number}` ensures a preview.
`githubsync` reads the repository and pull request through ordered read
sources, an app policy the remote composition passes in
(`DefaultPublicReadSources`):

1. `repository`: the app's own installation on that repository, so its reads
   and fetches spend that installation's rate limit. Its installation is
   looked up with the app JWT and cached per replica for ten minutes;
   installation webhooks clear the cache on the replica that receives them.
   Skipped when the app is not installed there.
2. `public`: the public installation.
3. `viewer`: the requesting browser session's GitHub connection. API tokens
   never lend theirs, and the fetcher never uses one. Skipped without a
   connected session.
4. `anonymous`: no credential, within GitHub's per-IP limit for
   unauthenticated requests, which every replica behind one egress address
   shares.

A refused credential moves the read to the next source: one that cannot be
obtained (as after an uninstall), a 401, a 403 that is not a rate limit (as an
organization's IP allow list or SAML enforcement answers) or a rate limit.
A 404 ends the chain, except at `repository`, whose installation's reach may be
stale; after any 404 `viewer` is skipped, so a viewer's access never reads a
repository the other sources cannot. Other errors end the chain. Each fallback
is logged. A private or missing repository answers failure `not_found` and a
repository over 500 MB `too_large`. When GitHub refuses every source, a rate
limit answers 429; otherwise failure `restricted` carries a `remedy`:
`sign_in` without a session, `connect_github` for a session without an active
GitHub connection, and none once the viewer's own access was refused. No
refusal is persisted. A pending refresh or an
unexpired snapshot is returned as is. Otherwise the request is admitted as a
fetch and advances the pull request's refresh generation with public demand,
without replacing the installation a follow recorded. The lease proceeds for
public demand without followers; followed pull requests keep their narrowed
installation token. A pull request only the public demands is reread through
the same sources without a viewer, and its fetch credential follows the source
that served that read. `repository` fetches with a token of that installation
narrowed to the repository with `contents:read`. `anonymous` fetches
anonymously over HTTPS (`Job.Public`, no token). For `public`, or when the
narrowed token cannot be minted, the public installation's token cannot be
narrowed to a repository outside it, so it is minted with `contents:read` and
`metadata:read` only after listing that installation's repositories finds no
private or internal one; otherwise, or when that check fails, the pull
request fetches anonymously and the server logs why. Unauthenticated clones
share GitHub's lower per-IP limits, so the public installation belongs on an
account that installs the app on one public repository only. Completion admits the public owner,
never with a notification, beside verified followers, and records the public
job, fetch time and head. `GET` projects status from that state: `queued`,
`fetching` (leased, or its admitted job still publishing), `failed` (backing
off, or a failed job, with a generic `fetch_failed` detail) and `ready`; the
newest ready context stays named while a refresh is pending. Expired previews
with nothing pending are not found until ensured again.

There is no polling and no webhook for these repositories. `POST …/refresh`
joins a pending refresh, does nothing within a minute of the last public read
of GitHub, rereads the pull request, and fetches only when its head changed or
the snapshot expired. Refresh and ensure of a refresh backing off after a
failure retry it now.

Only fetch-admitting requests count toward the limit: twenty per account per
hour for signed-in accounts; anonymously, five per client IP per hour from
`DIFFX_SERVER_CLIENT_IP_HEADER`, or thirty per hour server-wide without that
header, counted in the same Postgres fixed-window table as
sign-in attempts so replicas share it. A refusal answers 429 with
`Retry-After` until the window frees. Public routes need no CSRF token: they
change no account state, and the same-origin check still applies. Public
snapshots expire `public_retention_days` (console, 1–30, default 1) after
their last fresh fetch, read in the ingesting transaction; accounts keep
`retentionDays`.

Sign-in links from a preview return to Settings > GitHub: the app allowlists
`/settings/github` as `?next=`, and Google sign-in accepts the same allowlisted
`next`, keeps it in an HttpOnly cookie scoped to the callback, and redirects
there on success.

#### Push notifications

The remote server sends Web Push notifications of new pull request diffs to an
account's subscribed browsers. Push is enabled when `DIFFX_SERVER_PUBLIC_URL` is
https, or http on a loopback host for development; its origin is the VAPID
subject. Otherwise Settings reports push disabled and registering or testing a
device answers 409. The VAPID key pair is generated on the first enabled start
and stored in the server database (`push_keys`); replicas starting together
all load the first committed pair. It never rotates automatically, because
every browser subscription is bound to its public key. Local composition has
no push routes or delivery.

Devices register with a browser session and CSRF token, like GitHub
management. A subscription is identified by its push service endpoint (https;
plain http only to loopback hosts, and only when the public URL itself is
loopback, so a deployed server never posts to its own host), with a 65-byte
uncompressed P-256 `p256dh`
key, a 16-byte `auth` secret and a label of at most 120 characters.
Registering an endpoint again updates it; an endpoint registered by another
account moves to the registering account as a new device, because a browser
profile receives one account's notifications. A test notification is sent
synchronously; a push service reporting the device gone (404/410) removes it.

`githubsync` owns the trigger rule. Each completed refresh records the pull
request's state (`github_pull_requests.state`) and, with a captured snapshot,
its head SHA and draft flag (`github_pr_heads`). A snapshot announces at most
one event. A first snapshot (no recorded head) announces Opened only when open
and a `pull_request` webhook with action `opened`, `reopened` or
`ready_for_review` requested a refresh, so first follows, startup
reconciliation and Resync import existing pull requests silently. Later
snapshots announce, in priority order: Merged or Closed (without merging) when
the recorded state was open; Opened when a closed pull request reopens or an
open draft becomes ready for review; New commits when the head changed while
open. Reconciliation after downtime announces the same transitions. Metadata
edits announce nothing.

Each admitted, unmuted follower then applies its account's preferences
(`github_notification_preferences`; an absent row means the defaults), read
with its connected GitHub user ID in one query. Every condition must hold:
the event's audience allows the author (By me when the author's GitHub user ID
is the connection's, otherwise By others); Skip drafts excludes drafts; a
nonempty Only from list limits others' pull requests to its logins; Never from
excludes logins; a nonempty Into branches list limits base branches (exact, or
prefix for a trailing `*`); Mute titles excludes titles containing a term. All
matching ignores case. Defaults notify Opened for both audiences and nothing
else. `GET`/`PUT /api/v2/github/notifications` read and replace them (browser
session; PUT with CSRF): lists are trimmed, blanks dropped and duplicates
removed ignoring case; a list over 20 entries or an entry over 100 characters
answers 400. Preferences belong to the account and survive disconnecting
GitHub. Only admitted followers are notified, so lost follows get nothing; a
follower may mute a repository (`PATCH /api/v2/github/follows/{id}` with
`notify: false`), which keeps its snapshots and stops all its notifications. A
mute ends with its follow. The title is `owner/repo #N`; the body is the pull
request title (at most 120 characters), then `New PR by @author`,
`Reopened: PR by @author`, `Ready for review: PR by @author`,
`Updated by @author`, `Merged by @merger` (or `Merged: PR by @author`) or
`Closed without merging: PR by @author`.

Notification intent is an outbox: one row per notified follower, written in the
same transaction as that follower's ingestion admission and linked to its job,
so a failed refresh leaves neither. `pushservice`'s delivery worker waits while
the job is pending, drops the notification when the job failed, the account is
disabled or deleted, the stream is gone or push is disabled, and otherwise
resolves the published context to its stream and sends
`{"kind":"pull_request","title","body","url":"/streams/<streamId>","tag":"<streamId>","timestamp"}`
(Unix ms of the notification) with a 24-hour TTL, normal urgency and a topic
derived from the stream, so undelivered notifications of one stream collapse.
Each device's outcome is recorded as soon as its push service answers, so a
retry or restart never sends again to a device that accepted; an interrupted
send is uncertain and may repeat. Replicas share delivery: a worker claims one
notification at a time with `FOR UPDATE SKIP LOCKED` and a five-minute lease
(ten devices at the 30-second send timeout), and its token fences recording
outcomes, retrying and finishing. A worker whose claim was replaced abandons
the notification; an expired lease, as after a crash or shutdown, is claimable
again and resends only to devices without an outcome. Gone devices are removed, other refusals are
recorded per device, and rate limits, server failures and network errors retry
with exponential backoff from 30 seconds capped at an hour, or the push
service's longer `Retry-After`. Delivery gives up 24 hours after the
notification was recorded. Storage errors are logged and the worker keeps
running; shutdown cancels and joins it before storage closes.

### Browse and review

The comparison selector reads scopes of the open observation. It does not
collect Git state, advance to a newer observation, or mutate the index. Explicit
URL scope wins over the saved per-stream selection. Otherwise, captured staged
or unstaged edits select Uncommitted; a clean checkout selects Branch changes
when collected. Scope history preserves the open snapshot and comment draft.
Comments and reviewed marks remain separate per stream and scope; choosing a
new comparison does not migrate review state. Catalog change counts count
distinct paths across every captured scope, so staged edits cancelled by
unstaged edits do not disappear with an empty Combined diff.

When commits were captured, the selector also offers Commits: a read-only lens
on the same observation that steps oldest to newest with previous/next, a commit
list or Alt+Shift+[ and Alt+Shift+], shows the commit message, and offers “Open in Branch
changes” on file headers. `?commit=<oid>` selects a commit. Review state stays on
comparison scopes.

Navigation is project-driven. The Review bench queries
`/api/v2/contexts?latest=true`, which omits stale snapshots, and groups stream
heads by repository. A stream is one owner, source, repository, checkout, branch
and comparison policy; every context carries its opaque `streamId` and the
stream's current `latestContextId`. The bench hides clean, unavailable and
unknown-status heads and orders streams by recent code activity. Equal activity
uses stable stream and context identities. Attention is per account and
browser (phase 1; the server owns none of it yet): a head is New until its
stream was opened or marked viewed, Updated when the stream has a newer head
than the one opened or viewed, Viewed otherwise; merged or closed pull requests
and stale branches are Closed and drafts wait until ready. Only New and Updated
need attention and carry accent marks on bench rows, the Reviews breadcrumb
and header combobox rows; there is no global counter. First visits count heads
idle for a day as opened; opening a head marks it opened, and “Mark all
viewed”, “Mark viewed” and “Mark unread” set or clear a stream's mark. Ingestion events reload
the heads; when the viewed context's stream has a newer head, a notice offers it
without replacing the open review. URLs are live or pinned: `/streams/{streamId}`
opens the stream's latest head when loaded or navigated to, while
`/contexts/{contextId}` pins one snapshot. Bench rows, the review stepper,
header combobox choices, and “View latest” open
live URLs; the picker opens pinned ones; piped snapshots have no stream and stay
pinned. A live URL resolves once, so later arrivals raise the notice instead of
swapping the open review. With local collection enabled, loading `/` or a live
URL syncs the checkouts in the background, joining startup on the first load
through `POST /api/v2/collections?initial=true`. A live URL opens the requested
stream's first available head immediately. With review navigation `/` is the
Review bench for local and remote servers alike: it lists heads as each
checkout finishes collecting and preselects the collection's default (current
changed heads first, preferring the checkout containing the process's path,
then the most recently active) without opening it. Collection failures remain
visible above the list and offer Retry. A capture's `/` opens its most
recently active changed head. The local default MCP context uses the same
collection default.
The bench's view (Needs attention, All open, Closed), repository and agent
facets and filter live in its query string. On GitHub servers its header links
to History at `/history`, outside the review session: whole local days (Today,
7, 30 or 90 days, or 52 weeks while retained, stepping by window back to
retained history) of the reader's opened and merged pull requests. It opens on
an Overview (readout, activity chart, repositories, still open); the Pull
requests view pages the list, filtered by activity, current state, repository
and day in its query string (`?view=list&range=&end=&activity=&state=&repo=&day=`). A review's header leads with a
“Reviews” breadcrumb back to the bench's last URL in this tab and names the
open review as repository and branch comboboxes that filter as you type and
switch streams. Its stepper moves to the previous or next review in the order
the bench last listed in this tab and marks the open stream viewed or unread;
once every file is reviewed a notice offers the next review. The navigation
pane holds only the file sidebar; compact layouts open it as a drawer. The
header's “Search reviews” magnifier opens the review picker. A capture process
(`input: "capture"` in the local bootstrap: piped stdin or a fixture) serves
one fixed diff, so the shell shows no bench, breadcrumb, stepper, comboboxes,
search or picker; only checkout and remote processes navigate between
reviews. An
explicit local sync, like an arrival,
raises the notice instead of replacing the open review. A file chosen from the
tree, the keyboard, the toolbar or a comment stays selected; scrolling the diff
never changes the selection. File and change steps start from the selection
while it is on screen, otherwise from the viewport's top. Trailing space lets
the last file scroll to the top.

Activity is a producer estimate, separate from collection freshness and unread
state. Checkout collection takes the maximum of HEAD's committer time, changed
paths' modification times and the index modification time when staged changes
exist. Deleted paths use the nearest surviving directory's modification time.
Collection Git reads disable optional locks and diff's automatic index refresh
so they do not manufacture activity by updating the index timestamp during Sync.
Merge-base checkout comparisons include these local-change signals; objects-only
branch collection uses the captured target commit's committer time and ignores
the checkout. Missing activity falls back to captured collection time. Touches,
index rewrites and producer clocks can affect this heuristic. Activity failures
do not discard an otherwise valid diff; cancellation still stops collection.

The optional submission `activityAt` timestamp is projected as catalog
`lastChangedAt`. Current heads use their winning submission, including a fresh
submission that reuses an existing observation. Historical snapshots retain
their original activity; captured observation metadata never changes. Activity
does not participate in content identity, unchanged-upload suppression or stream
head selection. Unchanged submissions can update ordering without producing an
unread-content indicator. Piped history and the full catalog retain their
existing collection/submission chronology.

Optional `pullRequest` metadata (title, description, author, state, refs and
URL of a hosted pull request) follows the same rule: a current head shows its
winning submission's value, so a title edit or merge that leaves the diff
unchanged reuses the observation and still updates what the head shows, while
historical snapshots keep their captured value. It does not participate in
content identity. Only the server's GitHub integration authors it; public
ingestion rejects it with the reserved `github` source and trigger.

The review picker, opened by Cmd/Ctrl+K or the header's “Search reviews”
action, loads the full catalog only while open. It selects a
repository, then an observation identified by worktree, branch, source, run and time. Distinct
content from the same worktree remains independently selectable; unchanged
reviews reuse one context. Search supports repository, branch, worktree,
hostname, source and run metadata, plus harness/session ID/session name through
submission associations. Filters cover All / Latest / Stale, Host,
Branch and Worktree, with OR within a multi-select filter and AND across
filters. Filtering precedes repository grouping and counts. Latest snapshots
with changes are the default; the right-aligned All checkbox also includes
unavailable, empty and unknown-status entries. Unavailable entries remain
disabled and skipped by keyboard navigation. Selections persist while navigating
the picker. New collections make older snapshots stale within the same owner,
source, repository, checkout, branch and comparison policy; collection time wins over upload time,
with arrival order breaking ties. Fresh deduplicated submissions can make an
existing review latest again without changing its captured contents or metadata.
The durable stream head survives expiry and pruning so older retained snapshots
do not become latest through housekeeping.

Opening a context or switching scope loads its stored manifest, patches and
available contents through scoped REST endpoints; a commit reads them through
`/commits/{oid}/...`. MCP uses the same stored context and review services,
reading commits through `list_commits` and a `commit` argument. Preview reads validate scope/version and file
fingerprint through indexed stored identities, then read only that file's
preview. They do not decode the full manifest in Go. Context resolution and
catalog presentation project the captured source kind from stored metadata;
Stores still read source kind and file counts from stored manifests. No server
preview cache or schema change is required.
Comments and reviewed marks are mutable stored
state of the stream and scope, spanning its snapshots, so a review continues
across new collections; the captured diff stays immutable. Piped observations
form a stream of their own. Comment responses carry a server-computed placement
in the viewed snapshot. Line comments re-anchor by preserved code: the block
must occur exactly once on its side, preferring a match whose captured
surrounding lines also match; ambiguity never anchors. A found block is
`anchored` at its original lines or `moved`; otherwise it is `unchanged` when
it occurs once in collected full contents, else `outdated`. File comments follow
their path or a rename. Open outdated or unchanged comments can be carried to
the viewed snapshot as file comments keeping their original code and lines.
Reviewed marks carry to snapshots whose stored file patch is identical.

Each comment names its author: the user (`kind: user`, shown as “You”; legacy
comments without an author read as the user) or an agent (`kind: agent`) with a
self-reported name and client ID, marked `verified` only when the server
established the agent's identity. The stream belongs to one owner, so the user
needs no account identity on comments. Human REST writes record the user.
A comment holds one level of replies in creation order, each with its own
author, body, creation and edit time. Stores keep replies in their own table
beside the comment, so adding a reply is one atomic insert, never a rewrite of
the comment; replies end with their comment and with the stream's review state.
The user edits only their own replies and deletes any reply or comment in their
review; agent comments and replies are append-only, so the user answers them
instead of editing them. Resolving records the resolver and time; repeating it
keeps the first resolution and stays idempotent. An optional resolution note
joins the thread as the resolver's reply in the same transaction, also on a
repeat. Reopening clears the resolution. Comment lists accept an `author`
filter (`user` or `agent`) on the comment's author; replies do not affect it.
Exports name agent authors on comments and every reply's author; user comments
keep their original form.

A comment permalink is the review's live URL with `?comment={id}`
(`/streams/{streamId}?comment=` or, without a stream, `/contexts/{contextId}?comment=`).
Opening one waits for the stream's comments and diff, then uses comment
navigation: it selects the comment's scope and file, scrolls and pulses. The
parameter is consumed from the URL. An unknown ID leaves the review open with a
quiet notice.

MCP agents start from `find_feedback`. It resolves, within the owner's visible
reviews, a review or comment link (matched by path; scheme and host are
ignored), a full comment ID, or a unique comment ID prefix of at least eight
characters; otherwise checkout hints (repository name or remote URL, branch,
worktree, hostname) matched against latest stream heads; otherwise the
endpoint's context or the local default. Stream links and comment IDs follow
the stream's latest retained head; context links pin their snapshot. An
ambiguous prefix or several matching heads are reported with candidates, never
guessed. Agents write through `create_review_comment`, which validates the
range against the stored snapshot and captures code and anchor exactly as the
review UI's create does, `reply_to_review_comment`, and `resolve_review_comment`
for one or several comments, each resolved independently with an optional
note. They never edit or delete. Agent writes name the caller: a caller whose
identity the composition established supplies its recorded name and
verification; API tokens append the token name to the MCP client's
self-reported name; otherwise the client name alone, or `Agent` when absent.
Stateless requests carry the client name only under protocol `2026-07-28`.
The tool set is built per request, omitting write tools for callers whose
scopes exclude `comments:write`.

`GET /api/v2/events` supplies transient server-sent hints. `ingestion` events
name a changed context; `comments` events name the context and stream
(`streamId` empty for piped captures) after any committed comment, reply or
resolution change. The browser reloads the catalog on ingestion events and
reconnection, and reloads the open stream's comments on a matching comments
event, an empty-context ingestion event or reconnection. Reloading replaces
saved comments only; the comment draft and open reply composers stay. An arrival does not
silently replace the observation being reviewed. The event stream is a hint to
query durable state, not a durable queue or an event replay log. Every server
replica streams contexts and comment changes committed by any replica. An empty `contextId` means
changes may have been missed, such as after a replica's database listener
reconnects; clients reload the catalog as for any event.

## Data and identity

The conceptual model is:

```text
user
  repository grouping
    observations from any number of sources and checkouts
      captured metadata
      submissions and observing sessions
      immutable captured scopes, each with explicit comparison semantics
        manifest, patches, available contents
    review stream (source/checkout/branch/comparison, or one piped capture)
      mutable review state per scope, spanning its observations
```

An observation can also be unassociated with a repository, such as a standalone
piped patch. Server-assigned context, diff and version IDs identify stored
records; producer paths do not identify server files.

| Identity or metadata | Current meaning                                                                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account              | Local default user or remotely authenticated individual; never accepted as an arbitrary producer claim.                                                                                         |
| Repository key       | Enrolled in Git metadata, initially derived from sanitized remote URL or source/common directory; preserved through moves and remote changes. Different remote URL forms may enroll separately. |
| Source ID            | Stable local producer identity, or explicit `--source-id` for a container/installation. Hostname is a searchable label, not this identity.                                                      |
| Checkout key         | Enrolled per source in Git metadata, distinguishing linked worktrees and independent sources and surviving directory moves.                                                                     |
| Submission ID        | Identifies one collection and survives retries. A new collection gets a new ID.                                                                                                                 |
| Provenance           | Repository name, remote URL, path, worktree name, branch, HEAD, resolved comparison, hostname, harness/session, triggering directory, trigger, collection time and collector version.           |
| Stored time          | Server timestamp used for catalog ordering; separate from the producer's collection timestamp.                                                                                                  |

Accounts have stable opaque IDs independent of email, passwords, browser
sessions and API tokens. Every account is identified by one canonical,
case-insensitive email, unique across accounts; there are no usernames.
Password setup, signup and invite acceptance require an email and password,
and password sign-in and offline recovery take the email. Submitted emails are
not ownership-verified. Google accounts take the email Google verified at
creation. Migration 12 dropped usernames: Google accounts took Google's email,
email-named password accounts kept theirs, and the sole legacy handle account
(the operator's admin) took the operator's email; it is not rolling. Local mode automatically resolves one stable OS-backed
owner; users never manage local identity. A remote server has no default
credential. Each account has one sign-in method, fixed when it is created:
Google (it has a Google identity) or password. Admin is a role on a regular
account: admins use the app like any user and also sign in to the console
(`diffx-console`, a separate binary and origin over the same database), which
owns first-admin setup and account administration. `diffx-server` also serves
the same administration API (`/api/v2/admin/*`) and first-admin setup
(`/api/v2/setup`, `/api/v2/setup/google`), replacing the console; its admin
routes answer only admins' browser sessions, re-checked as each request
authenticates, and every other caller (anonymous, members, API tokens, OAuth
bearers, invalid credentials) gets the app's unknown-route 404. Setup through
`diffx-server` takes the secret the console logged; its Google setup returns to
`/settings`. Admins come only from first-admin setup or promotion. Setup creates an email-and-password account or, with the console's own Google
client, a Google account whose email Google verified; if that Google account
already has an app account, setup makes it the admin instead. The setup secret is consumed once under the admin lock.

Two admission settings, stored in Postgres (`app_settings`, one row), shape who
joins the app; only admins change them, in the console's Settings page.
`signup` lets anyone create an account without an invite; off, the app is
invite-only. `passwordSignup` lets new accounts choose a password, by signup
or invite acceptance. Password signup needs both. Both default on, on every
database including upgraded ones; production admins turn them off after deploy.
Existing password accounts are grandfathered: whatever `passwordSignup` says,
they sign in to the app, use sessions and API tokens, change their password and
complete reset links, so the app's password login and reset routes are always
present. The removed `DIFFX_SERVER_SIGNUP` and `DIFFX_SERVER_PASSWORD_SIGNIN`
variables and config keys `signup` and `passwordSignIn` stop startup, naming
the console setting that replaces each. The app's login offers Google first;
it shows the password form while `passwordSignup` is on, otherwise behind a
"Sign in with password" link. The console admits admins by password regardless
of these settings. A refused login is indistinguishable from a wrong password.

Each replica loads the settings before serving and reloads them on the
`diffx_settings` notification, sent in the writing transaction, and on listener
resync; a failed reload keeps the last snapshot. Bootstrap and the UI read the
snapshot. Open signup, password signup and password invite acceptance re-check
the setting under a shared row lock in the transaction that creates the
account, so closing admission takes effect immediately. A replica that loads
settings with Google unconfigured and `passwordSignup` off logs a warning: no
one new can join.

Invites come from the console and always create members. The link carries a
hashed one-time secret in its fragment, is shown once, expires after 48 hours
and replaces that email's pending invite. Accepting with Google requires a
verified email equal to the invite's;
accepting with a password (while `passwordSignup` is on) requires the invited
email and a password. Storage rechecks the email match when consuming the invite.
Either way the invite is used and the account created in
one transaction. Open signup with Google requires a verified email. Google
accounts are identified by their stable subject, not email: a changed email
keeps the account and updates its recorded email. Matching a password account's
submitted email never links it to a Google identity: Google signup with an
email another account has is refused (`email-taken`). Google sign-in uses the
authorization code flow with PKCE, state and nonce; a short-lived HttpOnly
cookie binds the flow to the starting browser and each state is consumed once.
Without signup or an invite, a Google account cannot create an account. Without
Google configuration, Google routes are absent.

Password reset links come from the console, `diffx-server`'s admin API,
`diffx-console user reset-password` or `diffx-server user reset-password
--email EMAIL` (reading the server's configuration). Links from `diffx-server`
open the app's `/reset-password` for every account, admins included. A link carries a hashed one-time secret in its fragment,
expires after 24 hours and replaces the account's pending link. Completing it
sets the password and revokes browser sessions, not API tokens, in one
transaction; the app completes member links.

Admins disable, enable or delete accounts other than their own, and promote or
demote them. The store refuses, atomically under an advisory lock, any change
that leaves no enabled admin. Disabling revokes the account's browser sessions and API tokens in the
same transaction and refuses new ones; enabling restores sign-in, not those
credentials. Deleting removes the account and everything it owns, including
queued ingestion jobs. Both notify every server replica, which stops the
account's active services, and the ingestion worker refuses jobs for
unavailable accounts.

Passwords use salted Argon2id hashes. Browser login creates a revocable opaque
seven-day server-side session in an HttpOnly, Secure, SameSite=Lax cookie. Unsafe
browser requests require a session CSRF token, including account management.
Server and console reject cross-origin and cross-site requests, except OAuth
callbacks and safe top-level document navigations to page routes, so links
opened from email or other sites load; APIs, MCP and control stay same-origin.
With a public URL, the server's OAuth protocol routes (metadata, token,
revocation and registration) also accept cross-origin requests with CORS,
because MCP clients call them from anywhere; they never read cookies.
`/oauth/authorize` is a page navigation, and consent stays a same-origin,
session and CSRF API. Every remote `diffx-server` response carries a strict
`Content-Security-Policy` (scripts, styles, connections, workers and frames
from its own origin only, WebAssembly compilation for highlighting, no
framing) and `X-Frame-Options: DENY`; the app's theme bootstrap is the static
`/theme.js`, never an inline script. Local mode sets no policy on its own
listener; browser and desktop gateways set theirs.
Password changes revoke existing sessions. Each process admits at most four
concurrent sign-in, signup, invite and reset attempts, and login failures do not
disclose whether an email has an account. Per-client limiting is off by default
because the listener's peer is the ingress, not the client. With
`DIFFX_SERVER_AUTH_RATE_LIMIT` it allows 20 attempts per client IP per minute,
a window starting at the first attempt, counted in Postgres so replicas share
it. The IP comes only from `DIFFX_SERVER_CLIENT_IP_HEADER`, which a trusted
ingress must overwrite with one address; enabling limiting without it fails
startup, and a missing or invalid value (a list, a port) answers 400. Plain HTTP development
must explicitly opt into insecure cookies; production uses HTTPS.

Users create multiple named API tokens in Settings. Secrets appear only on
creation; the server stores their hashes and expiry/revocation metadata. Expiry
defaults to 90 days and is selectable from 1–365 days. Two fixed presets apply:
`collector` permits ingestion, job polling, health and reconciliation catalog/
context metadata reads; `api` permits the owner's review REST/MCP, events and
ingestion. Neither preset permits account, password or token management. Those
operations require a browser session. A token's name labels agent comments,
replies and resolutions written with it through MCP. Revocation and expiry take effect at
authentication; rotating credentials does not change account or replay identity.

With a public URL, `diffx-server` is also an OAuth 2.1 authorization server
for its own MCP endpoint, so MCP clients connect through the browser instead
of a pasted token. Without one, OAuth routes are absent and MCP accepts only
API tokens. The issuer is the public URL; the protected resource is
`{public URL}/mcp`, published as RFC 9728 metadata, and tokens for it are
accepted on `/mcp` and `/mcp/contexts/{id}` only, never on REST. Unauthenticated
MCP requests answer 401 with a `WWW-Authenticate` challenge naming that
metadata; a token lacking `reviews:read` answers 403 `insufficient_scope`.
Clients are public: PKCE S256 is required and no client secret exists. A client
is identified either by an https client ID metadata document URL, fetched
with request forgery guards (public addresses only after resolution, no
redirects, 5 KiB, five seconds, cached five minutes per replica), whose
`client_id` must equal its URL; such clients are verified and shown with their
host. Or it registers dynamically (RFC 7591), unauthenticated and bounded like
sign-in; its name is its own claim and it is shown unverified. Redirect URIs
must be https or loopback http; a loopback redirect matches any port. An
invalid client or redirect URI is shown as an error page and never redirected
to. Authorization requires the RFC 8707 `resource`, waits up to ten minutes
for consent from the signed-in account (signing in first returns there), and
grants `reviews:read` always and `comments:write` only when requested and left
ticked. Codes are hashed, single use and expire after 60 seconds, bound to
client, redirect URI, PKCE challenge, scopes, resource and account; a replayed
code revokes the tokens it issued. Access tokens are opaque and last one hour;
refresh tokens rotate on use and last 30 days from their latest use;
presenting a rotated refresh token revokes its whole family. Each account has
at most one grant per client, recording its name, verification, scopes and
first and latest use; Settings › Connected agents lists grants and
disconnecting revokes every token issued under one. Disabling an account
revokes its grants and codes in the same transaction; deleting removes them.
Only hashes of codes and tokens are stored.

Every authenticated request reaches the application with its caller
(`internal/caller`): a browser session, an API token with its name, or an
OAuth client with its name, verification, client ID and granted scopes.
Scopes limit only OAuth callers; sessions and API tokens keep their existing
permissions. Local composition has no OAuth.

Each authenticated user can receive observations
from many containers, including identical branch and path names. Source, session
and checkout metadata preserve their differences. Provenance describes what a
producer reported; it is not proof of repository ownership or trustworthiness.
Review state is shared by every snapshot of the same user/source/repository/
checkout/branch/comparison stream. Sessions associate with those shared contexts;
renaming a session updates its searchable label without changing snapshot
metadata. The triggering session observed collection; it does not own every
worktree's edits.

The store (local SQLite or server Postgres) is the durable query source,
including the diff data itself. Reads need
neither Git nor a repository mount. Available full contents are captured within
a collection budget; unsupported or unavailable previews remain explicit.
Snapshot retention is configurable in whole days, default seven, after the last
fresh submission. Changing configuration preserves existing expiry until a
fresh submission; retries do not extend it. Reads enforce
expiry immediately; local and remote servers prune at startup and hourly,
removing all scopes and previews. A remote pass takes a transaction advisory
try-lock and skips while another replica's pass holds it. Commit diffs share their observation's
expiry: fresh matching submissions extend them, and pruning and deletion remove
them. Deleting or pruning a snapshot keeps its
stream's comments, replies and marks while another snapshot of the stream remains; the
same transaction deletes them with the stream's last snapshot. Compact replay
identities and stream heads survive deletion and expiry, preventing replay
resurrection and regression of freshness. Incompatible schemas are refused without resetting data;
only local `diffx` can back up older state and start fresh, after confirmation or
`--reset-state`. See architecture.md for the fresh-state procedures.

## Freshness and delivery

Composition decisions and trade-offs live in [architecture.md](architecture.md).

“Latest” means the most recently collected submission within a source, repository,
checkout, branch and comparison policy; arrival order breaks ties. Delayed uploads remain stale.
It does not mean verified current checkout state. Producer collection clocks and
submission arrival order can differ. The API does not contact producers to
establish freshness.

### Failure and retry semantics

Replay identity is **account + source ID + submission ID**. The server hashes
the validated request representation. A matching replay returns the original
context; different content under the same identity fails with a conflict.
A separate identity uses account, source, repository, checkout, branch, HEAD,
source kind, scopes, explicit comparison kinds, comparison policy and producer
content hash to reuse unexpired snapshots. Absent comparison kinds preserve the
legacy identity algorithm for queued submissions. Captured commit OIDs extend
this identity and the collector's unchanged-upload fingerprint only when
present, so earlier identities are unchanged and a snapshot without commits is
never reused for one with commits.
The hash covers full content before preview truncation, including binary and
untracked files, modes, renames and staged/unstaged state; mtime and ctime are
excluded. Unsupported full identities fail closed and remain independent.
Producers without a hash dedupe only known empty snapshots. Fresh matching
submissions retain separate retry mappings and provenance, refresh catalog
recency and reset expiry without replacing the original snapshot or review.

The CLI performs a bounded retry of the exact collected request after an
eligible transport failure. It does not recollect the checkout during that
retry. A lost response can mean the transaction committed; replay resolves that
uncertainty without creating a second observation. Validation and conflicting
requests fail explicitly rather than being retried as transport errors.

Manual sync suppresses unchanged uploads only with an acknowledgement less than
24 hours old, a matching complete fingerprint and session metadata, the same
server database identity, and a still-current server context. Matching pending
payloads reuse their original submission ID; stale saved collections require a
fresh submission to advance the stream head. Expired or deleted contexts are
recollected rather than suppressed.

Authenticated health establishes a destination identity bound to both account
and database. Verified pending payloads and acknowledgements use that identity,
so another token for the same account can recover uploads without changing replay
identity. Other accounts and databases remain separate. Offline captures whose
owner has not yet been verified stay bound to their original credential until
successful authentication transfers them to the verified destination; a rotated
credential cannot claim unknown-owner payloads.

Hook workers persist bounded immutable pending payloads and acknowledgements.
They retry after subsequent triggers or `collector retry`; no perpetual upload
process or guarantee that an agent hook will run exists. Scheduling remains
credential-specific. After an environment token changes, a separate recovery
worker can replay an already-bound capture only when all other routing settings
match and authenticated account, database and source exactly match its saved
target. Recovery never inspects or recollects the checkout. Unknown-owner
captures stay on their original route. Authentication failures retain queued
recovery for later retry; a durable receipt prevents duplicate recovery workers
from redelivering completed payloads. A newer original trigger stays queued for
retry under its original routing rather than inheriting recovery credentials.
Local acknowledgements
are scoped by session and reconciled with server state before suppressing
uploads. Pending data expires after seven days independently of server retention.
Manual producers report failures. Direct plugins implementing the
contract must preserve submission identity themselves when retrying. A later
manual collection has a new submission ID and may reuse matching content; it
is not a replay of a previous failed submission.

## Local and remote boundaries

Local and remote deployment share application/storage contracts and the HTTP
runtime. Local lifecycle discovery uses the owner-only socket for foreground
status, shutdown and instance-bound lifetime notification. The same socket serves the local REST,
MCP and web application; an optional loopback viewer serves browsers. Desktop
sessions use the socket by default. Explicit `diffx remote` adds authenticated
pinned TLS network access to allowlisted review/collection routes, excluding
private control, MCP, accounts and ingestion. Run-scoped pairing establishes
access to the stable personal owner, without distributed accounts. The server
retains credential hashes in memory; native clients keep owner-only cached
credentials. Web clients see only loopback origins and no TLS secrets.
SSH can forward the socket or viewer (`diffx connect ssh://HOST`); the client
gateway filters public review routes, while a raw socket forward carries private
controls too. Collection requests use shared services; Git stays on the server.

Distributed credentials establish owner identity before review REST, MCP, ingestion
jobs, job status or events can access data. OAuth access tokens reach only MCP;
OAuth metadata, token, revocation and registration routes are unauthenticated
protocol endpoints that hold no review data. Browser assets and mode/login bootstrap
remain accessible so unauthenticated users can sign in. Deployment probes are
also unauthenticated and uncached: `/healthz` reports a serving process without
the database, and `/readyz` answers 503 while the database refuses queries.
Neither reports a cause. Settings remain accessible
without reviews; creating a collector token supplies `remote.url`/`remote.token`
configuration. Plugins never fall back to local routing. Production terminates
TLS at the deployment boundary and mounts a persistent database volume.

## Extension direction

Implement new adapters against the existing consuming-package contracts and
behavioral conformance tests. Preserve atomic commit boundaries, owner isolation,
identity bytes and retry semantics. External queues need durable payload/status
storage plus transactional scheduling intent. Local SQLite retains one owning
process; server processes share Postgres and stay stateless.
