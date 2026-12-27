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

type PullRequestReviewAction = ActionOf<"github_pull_request_review">;
type PullRequestReviewOutcome = Outcome<"github_pull_request_review">;
type PullRequestPath = `/repos/${string}/pulls/${number}`;

interface GitHubPullRequest {
    state: string;
    merged?: boolean;
    locked?: boolean;
    head: { sha: string };
}

interface GitHubReview {
    user: { id: number } | null;
    id: number;
    state: string;
    commit_id: string | null;
}

interface CommitPage {
    data?: {
        repository: {
            pullRequest: {
                headRefOid: string;
                commits: {
                    nodes: Array<{ commit: { oid: string } }>;
                    pageInfo: {
                        hasPreviousPage: boolean;
                        startCursor: string | null;
                    };
                };
            } | null;
        } | null;
    };
    errors?: Array<{ type: string }>;
}

interface PullRequestReviewContext {
    path: PullRequestPath;
    reviewId: number;
    newCommits: number;
}

const pageSize = 100;
const commitsQuery = `query($owner:String!, $name:String!, $number:Int!, $before:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      headRefOid
      commits(last:100, before:$before) {
        nodes { commit { oid } }
        pageInfo { hasPreviousPage startCursor }
      }
    }
  }
}`;

const reviewEvents = {
    comment: "COMMENT",
    approve: "APPROVE",
    request_changes: "REQUEST_CHANGES",
} as const;

async function getPendingReview(
    github: GitHubClient,
    path: PullRequestPath,
): Promise<GitHubReview | undefined> {
    const viewer = await github<{ id: number }>("/user");
    for (let page = 1; ; page++) {
        const reviews = await github<GitHubReview[]>(
            `${path}/reviews?per_page=${pageSize}&page=${page}`,
        );
        const pending = reviews.find(
            (review): boolean =>
                review.state === "PENDING" && review.user?.id === viewer.id,
        );
        if (pending) return pending;
        if (reviews.length < pageSize) return undefined;
    }
}

async function getNewCommitCount(
    github: GitHubClient,
    {
        repository,
        pull_number,
    }: PullRequestReviewAction["github_pull_request_review"],
    head: string,
    commitId: string | null,
): Promise<number> {
    const [owner, name] = repository.split("/");
    let before: string | null = null;
    let count = 0;
    for (;;) {
        const page: CommitPage = await github<CommitPage>("/graphql", {
            method: "POST",
            body: {
                query: commitsQuery,
                variables: { owner, name, number: pull_number, before },
            },
        });
        const error = page.errors?.[0];
        if (error?.type === "FORBIDDEN")
            throw newGitHubError(403, "permission_denied");
        if (error?.type === "NOT_FOUND")
            throw newGitHubError(404, "resource_not_found");
        const pull = page.data?.repository?.pullRequest;
        if (error || !pull || pull.headRefOid !== head)
            throw new GitHubError(null, true, 502);
        const { nodes, pageInfo } = pull.commits;
        for (let i = nodes.length - 1; i >= 0; i--) {
            if (nodes[i]?.commit.oid === commitId) return count;
            count++;
        }
        if (!pageInfo.hasPreviousPage) return count;
        if (!pageInfo.startCursor || pageInfo.startCursor === before)
            throw new GitHubError(null, true, 502);
        before = pageInfo.startCursor;
    }
}

function newPullRequestReviewHandler(
    github: GitHubClient,
): Handler<"github_pull_request_review", PullRequestReviewContext> {
    return {
        async check({
            github_pull_request_review: review,
        }: PullRequestReviewAction): Promise<
            | { status: "ready"; context: PullRequestReviewContext }
            | PullRequestReviewOutcome
        > {
            const path: PullRequestPath = `/repos/${review.repository}/pulls/${review.pull_number}`;
            const pull = await github<GitHubPullRequest>(path);
            if (pull.state !== "open" || pull.merged)
                return { status: "skipped", skip_reason: "target_closed" };
            if (pull.locked) throw newGitHubError(423, "issue_locked");
            const pending = await getPendingReview(github, path);
            if (!pending)
                return {
                    status: "skipped",
                    skip_reason: "pending_review_not_found",
                };
            let newCommits = 0;
            if (pending.commit_id !== pull.head.sha) {
                if (review.new_commits_behavior === "skip")
                    return { status: "skipped", skip_reason: "new_commits" };
                newCommits = await getNewCommitCount(
                    github,
                    review,
                    pull.head.sha,
                    pending.commit_id,
                );
            }
            return {
                status: "ready",
                context: { path, reviewId: pending.id, newCommits },
            };
        },
        async act(
            { github_pull_request_review: review }: PullRequestReviewAction,
            { path, reviewId, newCommits }: PullRequestReviewContext,
        ): Promise<PullRequestReviewOutcome> {
            const payload =
                review.body === null
                    ? { event: reviewEvents[review.event] }
                    : { event: reviewEvents[review.event], body: review.body };
            const { id, html_url } = await github<{
                id: number;
                html_url: string;
            }>(`${path}/reviews/${reviewId}/events`, {
                method: "POST",
                body: payload,
            });
            return {
                status: "succeeded",
                result: {
                    review_id: id,
                    url: html_url,
                    new_commits: newCommits,
                },
            };
        },
    };
}

export async function deliverPullRequestReview(
    users: DurableObjectNamespace<UserStore>,
    tokens: TokenProvider,
    { user, scheduled_action }: Delivery,
): Promise<PullRequestReviewOutcome | undefined> {
    const store = users.getByName(user);
    const claimed = await store.claimPullRequestReview(scheduled_action);
    if (!claimed) return undefined;
    const { action, messageId } = claimed;
    let submitting = false;
    let outcome: PullRequestReviewOutcome;
    try {
        const token = await tokens.getToken(action.user);
        const handler = newPullRequestReviewHandler(githubClient(token));
        const checked = await handler.check(action);
        if (checked.status === "ready") {
            submitting = true;
            outcome = await handler.act(action, checked.context);
        } else {
            outcome = checked;
        }
    } catch (error) {
        const github = error instanceof GitHubError ? error : undefined;
        if (github?.error && !github.retryable) {
            outcome = { status: "failed", last_error: github.error };
        } else {
            if (!submitting || github?.error?.code === "rate_limited")
                await store.putAction(
                    { ...action, status: "scheduled" },
                    messageId,
                );
            throw error;
        }
    }
    await store.putAction({ ...action, ...outcome }, messageId);
    return outcome;
}
