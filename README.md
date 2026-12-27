# sendlater

Schedule GitHub comments and reviews to be sent later, for example tomorrow at 09:00.

Write your review or comment at night, and it reaches the team in the morning. Nothing runs on your laptop after you schedule.

> **Status:** contract and workspace scaffold. The work is tracked in the [issues](https://github.com/Adiguna7/sendlater/issues) and on the [project board](https://github.com/users/Adiguna7/projects/5).

## What it does

| Action        | At the send time                                                             |
| ------------- | ---------------------------------------------------------------------------- |
| PR review     | Your **pending review** is submitted as Comment, Approve, or Request changes |
| Issue comment | A comment is posted on an **issue** or on the **conversation tab of a PR**   |

Before it sends, it checks the target again. A closed PR, a review that is already submitted, or new commits can skip the action. Every result sends a notification.

## How it works

```
Firefox extension ──▶ Worker API ──▶ D1
                          │          ▲
                      action ID      │ load action
                          ▼          │
                       QStash ──▶ Worker delivery ──▶ GitHub
                                       └────────────▶ ntfy
```

1. Sign in with GitHub from Firefox. The extension keeps a sendlater session token.
2. Schedule a comment or review. The Worker takes the user from the session and saves the action in D1.
3. QStash sends the action ID to the Worker at the requested time. The Worker checks the target and runs the action as its owner.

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
bun run typecheck
bun run lint
bun test
bun run build
```

The Firefox MV3 scaffold builds into `extension/dist`. The background and content
scripts, popup and options page are placeholders for issues #5–7. The Worker
bundle exports the shared Worker helpers. Issues #2, #10 and #11 add HTTP
handlers, GitHub authorization and scheduling.

## API v1

Import the [contract](https://github.com/Adiguna7/sendlater/issues/1#issuecomment-8117443367)
from `@sendlater/shared`. Use Unix seconds for timestamps.

- Generate IDs with `getId` and the prefixes `usr`, `ses`, `sa` and `evt`. Use
  `getId("sl_ses")` for a session token and store only `hashSessionToken(token)`.
- Use `validateAction(input, { maxDelaySeconds })` on create and update. Set the
  scheduling window to match the queue limit. Check `"error" in result` and use
  `error.param` for the field path, for example `github_issue_comment.body`.
- Verify the QStash signature before calling `validateDelivery`. The delivery
  contains only `scheduled_action`. Look up the owner and payload in D1.
- Use `createEvent(action.id, outcome)` for notifications and logs. Keep text
  from comments, reviews and tokens out of errors and cancellation reasons.

## Worker storage

Run the migration from `worker/` with `bunx wrangler d1 migrations apply sendlater --local`.
For local development, put a base64-encoded random 32-byte `ENCRYPTION_KEY` in
`worker/.dev.vars`. Keep the deployed key in a Worker secret.

Use `getStorageCipher(env)` to encrypt the GitHub token pair and the entire
action input, including metadata. Bind the returned buffers to
`users.github_tokens_encrypted` and `scheduled_actions.payload_encrypted`.
AES-GCM binds each ciphertext to its owner and each action to its ID.
`getUserTokenProvider` reads the owner's token and delegates expired tokens
to the refresh function supplied by the authorization handler.
