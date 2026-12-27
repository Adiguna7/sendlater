# sendlater

Schedule GitHub comments and reviews to be sent later, for example tomorrow at 09:00.

Write your review or comment at night, and it reaches the team in the morning. Nothing runs on your laptop after you schedule.

> **Status:** planning. The work is tracked in the [issues](https://github.com/Adiguna7/sendlater/issues) and on the [project board](https://github.com/users/Adiguna7/projects/5).

## What it does

| Action | At the send time |
|---|---|
| PR review | Your **pending review** is submitted as Comment, Approve, or Request changes |
| Issue comment | A comment is posted on an **issue** or on the **conversation tab of a PR** |

Before it sends, it checks the target again. A closed PR, a review that is already submitted, or new commits can skip the action. Every result sends a notification.

## How it works

```
Firefox extension ──▶ Upstash QStash ──(send time)──▶ Cloudflare Worker ──▶ GitHub
  "Schedule" button      holds the action              checks the target,         │
  next to GitHub's                                     runs the action            ▼
  own buttons                                                          ntfy notification
```

1. The extension adds a **Schedule** button next to GitHub's **Comment** and **Submit review** buttons. It does not change GitHub's layout.
2. QStash holds the action until the send time.
3. The Worker checks the PR or issue, runs the action with your GitHub token, and sends a notification to your phone and desktop.

The extension has no GitHub token. Only the Worker has it, as a secret.

## Stack

- TypeScript, [Bun](https://bun.sh) (workspaces, tests, build)
- Firefox extension (Manifest V3)
- [Upstash QStash](https://upstash.com/docs/qstash) for scheduling
- [Cloudflare Workers](https://developers.cloudflare.com/workers/) for the send-time check
- [ntfy](https://ntfy.sh) for notifications

## Repo layout (planned)

```
shared/       the contract: objects, validation, errors, events
worker/       Cloudflare Worker: signature check, one handler per action type
extension/    Firefox extension: Schedule button, overlay, settings, action list
scripts/      local test, end-to-end test, release
```
