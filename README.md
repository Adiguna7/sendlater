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
```

The Firefox MV3 scaffold builds into `extension/dist`. The background and content
scripts, popup and options page are placeholders for issues #5–7. The Worker
entry point returns 404 until routes are added. Issues #2, #10 and #11 add HTTP
handlers, GitHub authorization and scheduling.

## API v1

Import the [contract](https://github.com/Adiguna7/sendlater/issues/1#issuecomment-8117443367)
from `@sendlater/shared`. Use Unix seconds for timestamps.

- Generate IDs with `getId` and the prefixes `usr`, `ses`, `sa` and `evt`. Call
  `store.createSession(expires_at)` to issue a session token.
- Use `validateAction(input, { maxDelaySeconds })` on create and update. Set the
  scheduling window to match the queue limit. Check `"error" in result` and use
  `error.param` for the field path, for example `github_issue_comment.body`.
- Verify the QStash signature before calling `validateDelivery`. The delivery
  contains `user` and `scheduled_action`. Load the action with
  `env.USERS.getByName(delivery.user).getAction(delivery.scheduled_action)`.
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

For local development, put a base64-encoded random 32-byte `ENCRYPTION_KEY`
in `worker/.dev.vars` and run `bunx wrangler dev` from `worker/`. Keep the
deployed key in a Worker secret.

- Route a bearer token with `getSessionUser(token)`. The embedded user ID is
  untrusted until `store.getSession(token)` finds a matching SHA-256 hash
  and checks expiry. The raw token is returned only at session creation.
- AES-GCM binds credentials to the user and each action to its owner and ID.
  `newUserTokenProvider` delegates expired tokens to the refresh function
  supplied by the authorization handler.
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
