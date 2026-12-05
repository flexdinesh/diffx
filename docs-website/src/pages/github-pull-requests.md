---
title: GitHub pull requests
description: Review open GitHub pull requests on a diffx server.
---

# GitHub pull requests

A `diffx-server` can review the open pull requests of GitHub repositories you
follow. Each pull request is its own review on the Reviews bench, beside
reviews from your machines. Its row shows its number, title, GitHub and
author. A banner above the diff shows its state, branches, a link to GitHub
and its description. Drafts wait under **All open** until they are ready.
Closed and merged pull requests move to the bench's **Closed** view; their
reviews also stay reachable through search until they expire.

This needs the distributed server, a GitHub App you create, and the
`diffx-fetcher` container.

## How it works

1. GitHub sends pull request events to the server's webhook.
2. The server records which pull requests need a refresh. Repeated events
   coalesce; redelivered events have no effect.
3. `diffx-fetcher` leases one pull request at a time over a private port. The
   server gives it a short-lived token that can only read that repository's
   contents.
4. The fetcher keeps a partial clone of each repository, downloads only the
   files the pull request changes, and computes the diff offline.
5. The server publishes the diff to every account that follows the repository
   and can still read it on GitHub.

The server checks access again when you open Settings, follow a repository or
resync, and before delivering to an account whose last check is older than
eight hours. GitHub does not retry failed webhook deliveries, so the server
also reconciles at startup and when you choose **Resync pull requests**.

## Create the GitHub App

In GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub
App** (or the same page of an organization).

Prefer an organization: its owners can manage the app's keys without your
personal account, and install screens name the organization. Create one app
per server, such as staging and production, because an app has one callback
and one webhook URL. GitHub rate limits count per installation and per user
token, not per app owner, so the app never spends your personal quota; only
GitHub calls diffx makes as a connected user count toward that user's limit.
Under **Where can this GitHub App be installed?**, choose **Any account** so
others can install it on their repositories.

- **Homepage URL**: your diffx server, such as `https://diffx.example.com`.
- **Callback URL**: `https://diffx.example.com/api/v2/github/callback`.
- **Expire user authorization tokens**: on.
- **Request user authorization (OAuth) during installation**: off.
- **Webhook URL**: `https://diffx.example.com/api/v2/github/webhooks`.
- **Webhook secret**: a long random value, such as the output of
  `openssl rand -hex 32`.
- **Repository permissions**: Contents read-only, Pull requests read-only,
  Metadata read-only.
- **Subscribe to events**: Pull request.

Installation and authorization events are delivered without a subscription.
After creating the app, note its App ID and Client ID, generate a client
secret, and generate a private key (`.pem`).

The webhook must reach the server over public HTTPS. Without it, pull requests
update only at server startup and on Resync.

## Configure the server

Set every variable; a partial set stops the server with the missing names.
Secrets are read only from the environment.

| Variable                               | Value                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| `DIFFX_SERVER_GITHUB_APP_ID`           | App ID                                                                               |
| `DIFFX_SERVER_GITHUB_CLIENT_ID`        | Client ID                                                                            |
| `DIFFX_SERVER_GITHUB_CLIENT_SECRET`    | Client secret                                                                        |
| `DIFFX_SERVER_GITHUB_PRIVATE_KEY_FILE` | Path to the private key file                                                         |
| `DIFFX_SERVER_GITHUB_WEBHOOK_SECRET`   | Webhook secret                                                                       |
| `DIFFX_SERVER_GITHUB_PUBLIC_URL`       | Browser-facing HTTPS origin, such as `https://diffx.example.com`                     |
| `DIFFX_SERVER_GITHUB_TOKEN_KEY`        | 32 random bytes in base64 (`openssl rand -base64 32`); encrypts stored GitHub tokens |
| `DIFFX_SERVER_FETCHER_SECRET`          | At least 32 characters (`openssl rand -hex 32`); shared with the fetcher             |

The server listens for the fetcher on `DIFFX_SERVER_INTERNAL_PORT` (default 7979) on the same host as its public listener. Never publish that port; only
the fetcher should reach it. Keep `DIFFX_SERVER_GITHUB_TOKEN_KEY` stable:
changing it requires every account to connect GitHub again.

## Run the fetcher

With Compose, put the variables above in a git-ignored `.env` beside
`compose.yaml`, mount the private key into the server with an override file,
and start the `github` profile:

```yaml
# compose.override.yaml
services:
  server:
    environment:
      DIFFX_SERVER_GITHUB_PRIVATE_KEY_FILE: /run/secrets/github-app.pem
    volumes:
      - ./github-app.pem:/run/secrets/github-app.pem:ro
```

```sh
docker compose --profile github up -d
```

The fetcher keeps mirrors in the `diffx-mirrors` volume and evicts the least
recently used ones above `DIFFX_FETCHER_DISK_LIMIT_GB` (default 20).
`DIFFX_FETCHER_CONCURRENCY` (default 2, at most 8) sets parallel fetches.

To run it elsewhere, build `docker build --target fetcher .` and set
`DIFFX_FETCHER_SERVER_URL` (the server's internal listener, such as
`http://server:7979`), `DIFFX_FETCHER_SECRET` and `DIFFX_FETCHER_MIRRORS`. The
fetcher needs Git 2.44 or later and HTTPS access to github.com.

## Connect and follow

1. Open **Account settings** and choose **Connect GitHub**. GitHub asks you to
   authorize the app, then returns to Settings.
2. Select **Choose repositories on GitHub** to install the app on the
   repositories you need. Connecting lets diffx see what you can read;
   installing lets the app read it. You can follow only repositories that both
   you and the app can read. Organization repositories may need an owner's
   approval. The list updates when you return to Settings.
3. Check the repositories to follow. Their open pull requests, drafts
   included, appear on the Reviews bench shortly.

**Resync pull requests** rechecks access and refreshes every followed
repository, including pull requests that closed without an event. Resync also
extends retention of pull requests that have not changed recently. If GitHub
access expires or is revoked, Settings asks you to connect again; followed
repositories receive nothing until then. **Disconnect**, in the menu beside
your GitHub login, removes the authorization and every follow; existing reviews
stay until they expire.

## History

**History**, in the Reviews bench header, recaps the pull requests your
connected GitHub account opened and merged in the repositories you follow.
Choose **Today**, **7 days** or **30 days**, plus **90 days** and **1 year**
(52 weeks) when your server keeps history that long; ‹ and › page to earlier
and later windows of whole days.

History opens on **Overview**: a line of totals (merged, opened, repositories,
median time from opening to merging, still open), an activity chart of merged
(solid) and opened (outlined) pull requests per hour, day or week, a table of
repositories, and the pull requests still open from the window. Pick a bar to
list that day or week, or a repository to list its pull requests.

**Pull requests** lists them grouped by day, newest first, loading more as you
scroll. **Merged** and **Opened** count each activity, **State now** counts
open, draft, closed and merged pull requests, and each repository shows its
merged · opened counts; each filters the list on click. A pull request opened
and merged in the same window counts once for each. Merged rows show how long
they took to merge, and rows open the pull request on GitHub. **Copy recap**
copies the listed pull requests as Markdown, grouped by repository, for a
standup or self-review.

History records pull requests as diffx reads them: when a webhook refreshes
one, when you follow a repository, and on **Resync pull requests**, which also
record pull requests closed in the last 30 days. It covers only repositories
you follow and leaves when you unfollow. History is kept for 30 days by
default; admins can keep up to 365 days in the **History retention (days)**
setting under Settings → Admin → Access, and you can page back as far as it keeps. Longer ranges
fill in as history accumulates: following or resyncing records only the last
30 days.

## Push notifications

A diffx server with an HTTPS public URL is an installable app that can notify
your devices about followed pull requests. The operator sets it with
`--public-url` or `DIFFX_SERVER_PUBLIC_URL`, such as
`https://diffx.example.com`; without it, Settings says push is off.

Turn notifications on once per device and browser:

1. Open **Account settings**. Under **Notifications**, choose **Turn on
   notifications** and allow them when the browser asks.
2. Choose **Send test notification** to check delivery.

On iPhone and iPad, notifications work only in the Home Screen app: in Safari,
tap **Share**, then **Add to Home Screen**, open diffx from the Home Screen and
turn notifications on there. Chromium browsers also offer **Install app**.

**What notifies** chooses, for all your devices, which followed pull request
events notify you:

- **Opened** (also reopened or marked ready for review), **New commits**,
  **Merged** and **Closed without merging**, each separately for pull requests
  **By me** and **By others**. Pull requests your agents open with your GitHub
  account count as yours. By default only **Opened** notifies, for both.
- **Skip drafts until they're ready for review**.
- **Only from** limits others' pull requests to these GitHub usernames, and
  **Never from** excludes authors such as `dependabot[bot]`.
- **Into branches** limits pull requests to these base branches; a trailing
  `*` matches a prefix, as in `release/*`.
- **Mute titles containing** skips pull requests whose title contains a term,
  such as `chore:`.

Lists are comma-separated and ignore case. Changes save as you make them.
Following a repository and **Resync pull requests** import existing pull
requests silently, and title edits never notify. Choosing a notification opens
its review, or focuses a window already showing it.

The bell beside each followed repository mutes or unmutes all its
notifications, whatever **What notifies** allows.
**Other devices** lists every device that receives them; remove one you no
longer use. Signing out stops notifications to that browser, and blocked
notifications are turned back on in the browser's site settings.

## Public pull request previews

Signed-in members can open any pull request in a public GitHub repository:
press Cmd/Ctrl+K (or **Search reviews**) and paste its link, or choose
**Open a pull request…** at the end of the list. A pull request from a
repository you follow opens its review on your bench, with comments; any other
opens a read-only preview. **‹ Reviews** in the preview's header returns to the
bench.

With previews on, anyone can also open a read-only preview without signing in:
paste its link on the diffx home page, or replace `github.com` with your diffx
host in its URL (`https://diffx.example.com/owner/repo/pull/123`). Previews have
no comments or reviewed marks; signing in leads to following your own
repositories.

Previews need the public installation (step 1). To turn them on for visitors
who are not signed in:

1. Set `DIFFX_SERVER_GITHUB_PUBLIC_INSTALLATION_ID` to the ID of an
   installation of your GitHub App, the number at the end of its settings URL
   (`…/settings/installations/<id>`). The server reads public repositories
   with its token; repositories need not install the app. Without it, previews
   stay off. Install the app for this purpose on an organization, with only
   one empty public repository selected: the fetcher then clones previews with
   that installation's token. If the installation can read any private
   repository, previews are cloned anonymously instead, under GitHub's lower
   limits for unauthenticated clones.
2. Upgrade `diffx-fetcher` with the server. A fetcher from an earlier release
   rejects the anonymous fetches previews use.
3. In Settings → Admin → Access, turn on **Public pull requests** and choose
   **Public retention (days)** (1–30, default 1): how long a preview is kept
   after its last fetch. With it off, only signed-in members can preview.

Repositories that installed your app are read and cloned through their own
installation, which spends that installation's GitHub rate limit, not the
public one's.

Some organizations refuse your app's tokens, for example with an IP allow list.
The server then falls back to the reader's own GitHub connection, if they are
signed in and have connected GitHub, and then to anonymous reads and clones.
If GitHub refuses all of these, the preview asks the reader to sign in or
connect GitHub when their own access could help.

Each pull request is fetched once and shared by every reader. Previews refresh
only when someone presses Refresh. Private or missing repositories, and
repositories over 500 MB, are refused. Signed-in members may fetch twenty
pull requests per hour each. Visitors who are not signed in are limited to five
per visitor per hour when `DIFFX_SERVER_CLIENT_IP_HEADER` names the header your
ingress sets to the client IP; without it, to thirty per hour for the whole
server.

## Limits

- A push, edit or state change creates a new snapshot in the same review
  stream, so comments and reviewed marks carry across force-pushes.
- Pull request descriptions render as Markdown without raw HTML; images show
  as links and are never loaded.
- Repositories cloned over SSH, or without `.git` in their HTTPS remote, group
  separately from their pull requests.
- Very large pull requests can exceed collection time or preview limits.
