import type { ActionOf, Delivery, Outcome } from "@sendlater/shared";
import {
    type GitHubClient,
    GitHubError,
    githubClient,
    newGitHubError,
} from "./github";
import type { Handler } from "./index";
import type { TokenProvider } from "./tokens";
import type { UserStore } from "./user-store";

type Comment = ActionOf<"github_issue_comment">;
type CommentOutcome = Outcome<"github_issue_comment">;
type IssuePath = `/repos/${string}/issues/${number}`;

function newIssueCommentHandler(
    github: GitHubClient,
): Handler<"github_issue_comment", IssuePath> {
    return {
        async check({
            github_issue_comment: comment,
        }: Comment): Promise<
            { status: "ready"; context: IssuePath } | CommentOutcome
        > {
            const path: IssuePath = `/repos/${comment.repository}/issues/${comment.issue_number}`;
            const issue = await github<{ state: string; locked: boolean }>(
                path,
            );
            if (issue.locked) throw newGitHubError(423, "issue_locked");
            if (
                issue.state === "closed" &&
                comment.closed_issue_behavior === "skip"
            )
                return { status: "skipped", skip_reason: "target_closed" };
            return { status: "ready", context: path };
        },
        async act(
            { github_issue_comment: { body } }: Comment,
            path: IssuePath,
        ): Promise<CommentOutcome> {
            const { id, html_url } = await github<{
                id: number;
                html_url: string;
            }>(`${path}/comments`, { method: "POST", body: { body } });
            return {
                status: "succeeded",
                result: { comment_id: id, url: html_url },
            };
        },
    };
}

export async function deliverIssueComment(
    users: DurableObjectNamespace<UserStore>,
    tokens: TokenProvider,
    { user, scheduled_action }: Delivery,
): Promise<CommentOutcome | undefined> {
    const store = users.getByName(user);
    const claimed = await store.claimIssueComment(scheduled_action);
    if (!claimed) return;
    const { action, messageId } = claimed;
    let posting = false;
    let outcome: CommentOutcome;
    try {
        const token = await tokens.getToken(action.user);
        const handler = newIssueCommentHandler(githubClient(token));
        const checked = await handler.check(action);
        if (checked.status === "ready") {
            posting = true;
            outcome = await handler.act(action, checked.context);
        } else {
            outcome = checked;
        }
    } catch (error) {
        if (
            !(error instanceof GitHubError) ||
            error.retryable ||
            !error.error
        ) {
            if (
                !posting ||
                (error instanceof GitHubError &&
                    error.error?.code === "rate_limited")
            )
                await store.putAction(
                    { ...action, status: "scheduled" },
                    messageId,
                );
            throw error;
        }
        outcome = { status: "failed", last_error: error.error };
    }
    await store.putAction({ ...action, ...outcome }, messageId);
    return outcome;
}
