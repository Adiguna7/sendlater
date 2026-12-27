# sendlater

Schedule GitHub comments and reviews to be sent later, for example tomorrow at 09:00.

Write your review or comment at night, and it reaches the team in the morning. Nothing runs on your laptop after you schedule.

## What it does

| Action        | At the send time                                                             |
| ------------- | ---------------------------------------------------------------------------- |
| PR review     | Your **pending review** is submitted as Comment, Approve, or Request changes |
| Issue comment | A comment is posted on an **issue** or on the **conversation tab of a PR**   |

Before it sends, it checks the target again. A closed PR, a review that is already submitted, or new commits can skip the action. Every result sends a notification.

## How it works

```
Firefox extension ──▶ Worker API ──▶ UserStore (one per user)
                          │          ▲
                   user + action IDs │ load action
                          ▼          │
                       QStash ──▶ Worker delivery ──▶ GitHub
                                       └────────────▶ ntfy
```

1. Sign in with GitHub from Firefox. The extension keeps a sendlater session token.
2. Schedule a comment or review. The Worker takes the user from the session and saves the action in that user’s Durable Object.
3. QStash sends the user and action IDs to the Worker at the requested time. The Worker checks the target and runs the action as its owner.

## Stack

- TypeScript, [Bun](https://bun.sh) (workspaces, tests, build)
- Firefox extension (Manifest V3)
- [Upstash QStash](https://upstash.com/docs/qstash) for scheduling
- [Cloudflare Workers](https://developers.cloudflare.com/workers/) for the send-time check
- [ntfy](https://ntfy.sh) for notifications

## Repo layout

```
shared/       the contract: objects, validation, errors, events
worker/       Cloudflare Worker: signature check, one handler per action type
extension/    Firefox extension: Schedule button, overlay, settings, action list
```

## Development

Use Bun 1.5.0 from the repo root.

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
bun run lint
bun run build
bun test
```

The Firefox MV3 scaffold builds into `extension/dist`. The background and content
scripts and popup handle GitHub sign-in. The options page is still a placeholder. The authentication flow runs in a local
Wrangler instance with two users, isolated storage and simulated GitHub
responses. It needs no live credentials.

## GitHub sign-in

Register a GitHub App with expiring user tokens and read/write access to Issues
and Pull requests. Set the callback to the URL from
`browser.identity.getRedirectURL()`. For local development, set these values in
`worker/.dev.vars` and run `bunx wrangler dev` from `worker/`.

- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` come from the GitHub App.
- `GITHUB_REDIRECT_URI` must match the registered callback exactly.
- `ENCRYPTION_KEY` is a base64-encoded random 32-byte key.

Keep credentials and the encryption key in Worker secrets. The extension
checks OAuth state before sending the code and redirect URI to
`POST /v1/sessions`. Only the sendlater session token goes back to the
extension. Each authenticated request renews the session for 90 days.
`DELETE /v1/sessions/current` revokes the GitHub token and removes the session.

The extension reads two values at build time. Set both before you build, or
sign-in fails:

```sh
export SENDLATER_API_URL=https://sendlater.<account>.workers.dev
export SENDLATER_GITHUB_CLIENT_ID=<GitHub App client ID>
bun run --cwd extension build
bunx web-ext run --source-dir extension/dist
```

The session token stays in `browser.storage.local`. The popup shows the GitHub
login and "Sign out". An expired session goes back to "Sign in with GitHub".

The background script sends schedule, update, cancel and list requests to
`/v1/scheduled_actions` with the session token. A 401 reply removes the session
and asks to sign in again. The popup lists the actions with their status and
the reason for a skipped or failed action. A scheduled action has Edit, for
the send time and text, and Cancel.

## Deliveries

QStash calls `POST /v1/deliveries` at `send_at`. Put the QStash signing keys in
`worker/.dev.vars` and in Worker secrets as `QSTASH_CURRENT_SIGNING_KEY` and
`QSTASH_NEXT_SIGNING_KEY`. A request without a valid signature for its URL
gets 401.

- A final result (`succeeded`, `skipped`, `failed`) or no action to run gets 200.
  A temporary error gets 500, so QStash retries only that.
- Each final result is one JSON log line with the user and the event.
- Publish with `Upstash-Failure-Callback` set to `/v1/deliveries/failed`. After
  the last retry, it marks a `scheduled` or `processing` action `failed` with
  `delivery_failed`.

## Release

A merge to `main` deploys. GitHub Actions runs the checks first, in the
`production` environment.

- `Deploy Worker` runs `wrangler deploy` when `worker/`, `shared/` or the
  lockfile changes. The first deploy applies the `v1` migration that creates
  the `UserStore` SQLite class. Workers logs keep the delivery log lines.
- `Release extension` runs when `extension/`, `shared/` or the lockfile
  changes. It sets the version to `<major>.<minor>.<run number>`, signs the
  build as unlisted on addons.mozilla.org and attaches the `.xpi` to a GitHub
  release.

Set these in the `production` environment of the repository:

- Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`.
- Variables: `SENDLATER_API_URL` (the Worker URL) and
  `SENDLATER_GITHUB_CLIENT_ID` (the GitHub App client ID).

Set the Worker secrets once with `bunx wrangler secret put <name>` from
`worker/`. Deploys keep them: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
`GITHUB_REDIRECT_URI`, `ENCRYPTION_KEY`, `QSTASH_TOKEN`,
`QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY`. Changing
`ENCRYPTION_KEY` makes stored tokens and actions unreadable.

The GitHub App callback must equal `browser.identity.getRedirectURL()` of the
signed extension. Install the app on each repository that sendlater posts to.
A user token reaches only the repositories where the app is installed.

## API v1

Import the [contract](https://github.com/Adiguna7/sendlater/issues/1#issuecomment-8117443367)
from `@sendlater/shared`. Use Unix seconds for timestamps.

- Use `authenticate(request, env)` to get the session owner's `user` and
  `store`. Reject missing or expired sessions with `authentication_required`.
  The numeric GitHub account ID determines the user ID even if the login changes.
- Use `validateAction(input, { maxDelaySeconds })` on create and update. The
  scheduling window is 7 days, the QStash delay limit. Check `"error" in result` and use
  `error.param` for the field path, for example `github_issue_comment.body`.
- `/v1/scheduled_actions` creates, gets, updates, cancels and lists the session
  owner's actions. Another user's action answers `action_not_found` (404). An
  action that is no longer `scheduled`, or an update after `send_at`, answers
  `action_not_editable` (409). Each user can make 60 requests per minute,
  then gets `rate_limited` (429).
- Create and update publish `{ scheduled_action, user }` to
  `<origin>/v1/deliveries` with `Upstash-Not-Before` set to `send_at` and the
  failure callback `<origin>/v1/deliveries/failed`. Update and cancel cancel
  the previous QStash message. Set `QSTASH_TOKEN` as a Worker secret.
- `POST /v1/deliveries` verifies the QStash signature before calling
  `validateDelivery`, then runs the handler of the action's `type`.
- For a verified comment delivery, call
  `handleIssueComment(store, tokens, delivery.scheduled_action)` with the same store.
  It claims the due action, checks the conversation, and saves the outcome.
  An empty return means there was no action to run. Temporary failures before posting
  and rate limits restore the schedule for retry. An interrupted delivery or an
  uncertain POST result leaves the action in `processing`. Check GitHub before
  manually retrying it to avoid a duplicate comment.
- Use `createEvent(action.id, outcome)` for notifications and logs. Keep text
  from comments, reviews and tokens out of errors and cancellation reasons.

## Worker storage

Wrangler registers `UserStore` as a SQLite-backed Durable Object through
`new_sqlite_classes`. Each user ID names one object in `env.USERS`. The object
uses the key-value API for the user profile, GitHub credentials, sessions
and actions.

- Route a bearer token with `getSessionUser(token)`. The embedded user ID is
  untrusted until `store.getSession(token)` finds a matching SHA-256 hash
  and checks expiry. The raw token is returned only at session creation.
- AES-GCM binds credentials to the user and each action to its owner and ID.
  Create `newUserTokenProvider(env.USERS, delivery.scheduled_action)` for
  each delivery. The store serializes refresh and saves both rotated tokens
  together. If authorization has expired or been revoked, it records the
  action failure with `github_reauthorization_required`. Temporary failures can be retried.
- `putAction` writes the encrypted action and its list summary together.
  `listActions` filters summaries by status, orders them newest first and
  decrypts only the requested page. The QStash message ID stays internal.

## Scheduled PR reviews

Call `handlePullRequestReview(store, tokens, delivery.scheduled_action)` with
the store from `env.USERS.getByName(delivery.user)` after verifying the delivery
signature. It skips a store without a user, claims a due review, checks GitHub
for that user's pending review and saves the outcome. A missing return value
means no action was claimed.

With `new_commits_behavior: "send"`, the handler counts commits back from the
PR head to the reviewed commit. If a force-push removed that commit, it counts
all commits currently on the PR. A rate limit or temporary error before
submission allows a retry. If the submission result is uncertain, the action
stays in `processing`. Check GitHub before retrying it manually.

Run `bun test` from the root to exercise delivery in Miniflare with simulated
GitHub responses.
