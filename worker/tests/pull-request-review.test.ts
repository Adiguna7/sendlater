import { afterAll, beforeAll, expect, test } from "bun:test";
import {
    type ActionOf,
    API_VERSION,
    getId,
    type Outcome,
} from "@sendlater/shared";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

type ReviewAction = ActionOf<"github_pull_request_review">;
type ScheduledReviewAction = ReviewAction & { status: "scheduled" };
type ReviewInput = ReviewAction["github_pull_request_review"];
type DeliveryReceipt = {
    outcome?: Outcome<"github_pull_request_review"> | "retry";
    stored: { action: ReviewAction; messageId: string | null };
};

interface RecordedGitHubCall {
    method: string;
    url: string;
    auth: string | null;
    body: string;
}

interface PullRequestFixture {
    state: "open" | "closed";
    merged?: boolean;
    locked?: boolean;
    headSha: string;
    commits: string[];
    reviews: Array<{
        id: number;
        author?: number;
        state: string;
        commit_id: string | null;
    }>;
    failNextGetStatus?: number;
    failSubmitStatus?: number;
}

function jsonResponse(payload: unknown, status = 200): Response {
    return Response.json(payload, { status });
}

const pulls = new Map<number, PullRequestFixture>();
const calls: RecordedGitHubCall[] = [];
let runtime: Miniflare;
let nextPullNumber = 100;

async function handleGitHubRequest(request: Request): Promise<Response> {
    const body = await request.text();
    const method = request.method;
    calls.push({
        method,
        url: request.url,
        auth: request.headers.get("Authorization"),
        body,
    });
    const parsed = new URL(request.url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (method === "GET" && parsed.pathname === "/user")
        return jsonResponse({ id: 7 });
    if (method === "POST" && parsed.pathname === "/graphql") {
        const { variables } = JSON.parse(body);
        const pull = pulls.get(variables.number);
        if (!pull || variables.owner !== "example" || variables.name !== "repo")
            return jsonResponse({ errors: [{ type: "NOT_FOUND" }] });
        const end = Number(variables.before ?? pull.commits.length);
        const start = Math.max(0, end - 100);
        return jsonResponse({
            data: {
                repository: {
                    pullRequest: {
                        headRefOid: pull.headSha,
                        commits: {
                            nodes: pull.commits
                                .slice(start, end)
                                .map((oid) => ({ commit: { oid } })),
                            pageInfo: {
                                hasPreviousPage: start > 0,
                                startCursor: String(start),
                            },
                        },
                    },
                },
            },
        });
    }
    const pullNumber = Number(parts[4]);
    const pull = pulls.get(pullNumber);
    if (!pull) return jsonResponse({ message: "Not Found" }, 404);
    if (method === "GET" && pull.failNextGetStatus !== undefined) {
        const status = pull.failNextGetStatus;
        pull.failNextGetStatus = undefined;
        return jsonResponse({ message: "Temporary error" }, status);
    }
    if (method === "GET" && parts.length === 5) {
        return jsonResponse({
            state: pull.state,
            merged: pull.merged ?? false,
            locked: pull.locked ?? false,
            commits: pull.commits.length,
            head: { sha: pull.headSha },
        });
    }
    if (method === "GET" && parts[5] === "reviews") {
        const page = Number(parsed.searchParams.get("page") ?? "1");
        const perPage = Number(parsed.searchParams.get("per_page") ?? "100");
        const start = (page - 1) * perPage;
        return jsonResponse(
            pull.reviews
                .slice(start, start + perPage)
                .map(({ author, ...review }) => ({
                    ...review,
                    user: { id: author ?? 7 },
                })),
        );
    }
    if (method === "POST" && parts[5] === "reviews" && parts[7] === "events") {
        if (pull.failSubmitStatus) {
            const status = pull.failSubmitStatus;
            pull.failSubmitStatus = undefined;
            return jsonResponse({}, status);
        }
        const reviewId = Number(parts[6]);
        const target = pull.reviews.find(
            (review): boolean =>
                review.id === reviewId && review.state === "PENDING",
        );
        if (!target)
            return jsonResponse(
                { message: "Can not submit a review that is not pending" },
                422,
            );
        const submitted = JSON.parse(body) as { event: string };
        target.state =
            submitted.event === "APPROVE"
                ? "APPROVED"
                : submitted.event === "REQUEST_CHANGES"
                  ? "CHANGES_REQUESTED"
                  : "COMMENTED";
        return jsonResponse({
            id: reviewId,
            html_url: `https://github.com/example/repo/pull/${pullNumber}#pullrequestreview-${reviewId}`,
        });
    }
    return new Response(null, { status: 404 });
}

beforeAll(async (): Promise<void> => {
    const config = (await Bun.file(
        `${import.meta.dir}/../wrangler.jsonc`,
    ).json()) as {
        compatibility_date: string;
        compatibility_flags?: string[];
    };
    const build = await Bun.build({
        entrypoints: [
            `${import.meta.dir}/fixtures/pull-request-review-worker.ts`,
        ],
        external: ["cloudflare:workers"],
    });
    const script = build.outputs[0];
    if (!script) throw new Error("Failed to bundle the test Worker.");
    runtime = new Miniflare(
        convertV4MiniflareOptions({
            script: await script.text(),
            modules: true,
            compatibilityDate: config.compatibility_date,
            compatibilityFlags: config.compatibility_flags,
            bindings: {
                ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
            },
            durableObjects: {
                USERS: { className: "UserStore", useSQLite: true },
            },
            outboundService: handleGitHubRequest,
        }),
    );
    await runtime.ready;
});

afterAll(async (): Promise<void> => {
    await runtime.dispose();
});

function seedPullRequest(fixture: PullRequestFixture): number {
    const pullNumber = nextPullNumber++;
    pulls.set(pullNumber, fixture);
    return pullNumber;
}

async function scheduleReview(
    pullNumber: number,
    overrides: Partial<Omit<ReviewInput, "repository" | "pull_number">> = {},
    sendAt = 2,
    withUser = true,
): Promise<ScheduledReviewAction> {
    const action: ScheduledReviewAction = {
        id: getId("sa"),
        object: "scheduled_action",
        api_version: API_VERSION,
        user: getId("usr"),
        created: 1,
        send_at: sendAt,
        metadata: {},
        type: "github_pull_request_review",
        github_pull_request_review: {
            repository: "example/repo",
            pull_number: pullNumber,
            event: overrides.event ?? "request_changes",
            body:
                overrides.body === undefined
                    ? "Please check the retry handling."
                    : overrides.body,
            new_commits_behavior: overrides.new_commits_behavior ?? "skip",
        },
        status: "scheduled",
        canceled_at: null,
        cancellation_reason: null,
        skip_reason: null,
        last_error: null,
        result: null,
    };
    const url = new URL(await runtime.ready);
    if (!withUser) url.searchParams.set("without_user", "");
    const response = await fetch(url, {
        method: "PUT",
        body: JSON.stringify(action),
    });
    expect(response.status).toBe(204);
    return action;
}

async function deliver(action: ReviewAction): Promise<DeliveryReceipt> {
    const response = await fetch(await runtime.ready, {
        method: "POST",
        body: JSON.stringify(action),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as DeliveryReceipt;
}

function getCalls(action: ReviewAction): RecordedGitHubCall[] {
    return calls.filter(
        (call): boolean => call.auth === `Bearer token-${action.user}`,
    );
}

test("submits a pending review once and keeps the result across a second delivery after success", async (): Promise<void> => {
    const pullNumber = seedPullRequest({
        state: "open",
        headSha: "sha-1",
        commits: ["sha-1"],
        reviews: [
            { id: 10, state: "COMMENTED", commit_id: "sha-0" },
            { id: 42, state: "PENDING", commit_id: "sha-1" },
        ],
    });
    const action = await scheduleReview(pullNumber, {
        event: "request_changes",
        body: "Please check the retry handling.",
    });

    const [first, second] = await Promise.all([
        deliver(action),
        deliver(action),
    ]);
    const expected: Outcome<"github_pull_request_review"> = {
        status: "succeeded",
        result: {
            review_id: 42,
            url: `https://github.com/example/repo/pull/${pullNumber}#pullrequestreview-42`,
            new_commits: 0,
        },
    };
    expect([first?.outcome, second?.outcome]).toContainEqual(expected);
    expect([first?.outcome, second?.outcome]).toContain(undefined);

    const replay = await deliver(action);
    expect(replay.outcome).toBeUndefined();
    expect(replay.stored).toEqual({
        action: { ...action, ...expected },
        messageId: "msg_1",
    });

    const auth = `Bearer token-${action.user}`;
    const base = `https://api.github.com/repos/example/repo/pulls/${pullNumber}`;
    expect(getCalls(action)).toEqual([
        { method: "GET", url: base, auth, body: "" },
        { method: "GET", url: "https://api.github.com/user", auth, body: "" },
        {
            method: "GET",
            url: `${base}/reviews?per_page=100&page=1`,
            auth,
            body: "",
        },
        {
            method: "POST",
            url: `${base}/reviews/42/events`,
            auth,
            body: JSON.stringify({
                event: "REQUEST_CHANGES",
                body: "Please check the retry handling.",
            }),
        },
    ]);
});

test("skips a closed or merged pull request with target_closed", async (): Promise<void> => {
    for (const merged of [false, true]) {
        const pull = seedPullRequest({
            state: "closed",
            merged,
            headSha: "sha-1",
            commits: ["sha-1"],
            reviews: [{ id: 50, state: "PENDING", commit_id: "sha-1" }],
        });
        const action = await scheduleReview(pull);
        const receipt = await deliver(action);
        const expected = {
            status: "skipped",
            skip_reason: "target_closed",
        } as const;
        expect(receipt.outcome).toEqual(expected);
        expect(receipt.stored.action).toMatchObject(expected);
        expect(getCalls(action)).toHaveLength(1);
    }
});

test("skips an already submitted review", async () => {
    const pull = seedPullRequest({
        state: "open",
        headSha: "sha-1",
        commits: ["sha-1"],
        reviews: [{ id: 10, state: "COMMENTED", commit_id: "sha-1" }],
    });
    const action = await scheduleReview(pull);
    expect((await deliver(action)).outcome).toEqual({
        status: "skipped",
        skip_reason: "pending_review_not_found",
    });
    expect(getCalls(action).some((call) => call.method === "POST")).toBe(false);
});

test("skips when only another user has a pending review", async (): Promise<void> => {
    const pullNumber = seedPullRequest({
        state: "open",
        headSha: "sha-2",
        commits: ["sha-1", "sha-2"],
        reviews: [
            { id: 77, state: "APPROVED", commit_id: "sha-1" },
            { id: 78, state: "PENDING", commit_id: "sha-2", author: 8 },
        ],
    });
    const action = await scheduleReview(pullNumber, {
        event: "approve",
        body: null,
    });
    const receipt = await deliver(action);
    expect(receipt.outcome).toEqual({
        status: "skipped",
        skip_reason: "pending_review_not_found",
    });
    expect(receipt.stored.action).toMatchObject({
        status: "skipped",
        skip_reason: "pending_review_not_found",
    });
    expect(getCalls(action).map((call): string => call.method)).toEqual([
        "GET",
        "GET",
        "GET",
    ]);
});

test("follows skip and send new_commits_behavior when the pull request head moved past commit_id", async (): Promise<void> => {
    const skipPull = seedPullRequest({
        state: "open",
        headSha: "sha-3",
        commits: ["sha-1", "sha-2", "sha-3"],
        reviews: [{ id: 88, state: "PENDING", commit_id: "sha-1" }],
    });
    const skipAction = await scheduleReview(skipPull, {
        event: "comment",
        body: "Looks good overall.",
        new_commits_behavior: "skip",
    });
    const skipReceipt = await deliver(skipAction);
    expect(skipReceipt.outcome).toEqual({
        status: "skipped",
        skip_reason: "new_commits",
    });
    expect(skipReceipt.stored.action).toMatchObject({
        status: "skipped",
        skip_reason: "new_commits",
    });
    expect(getCalls(skipAction).map((call): string => call.method)).toEqual([
        "GET",
        "GET",
        "GET",
    ]);

    const sendPull = seedPullRequest({
        state: "open",
        headSha: "sha-4",
        commits: ["sha-1", "sha-2", "sha-3", "sha-4"],
        reviews: [{ id: 89, state: "PENDING", commit_id: "sha-1" }],
    });
    const sendAction = await scheduleReview(sendPull, {
        event: "approve",
        body: null,
        new_commits_behavior: "send",
    });
    const sendReceipt = await deliver(sendAction);
    expect(sendReceipt.outcome).toEqual({
        status: "succeeded",
        result: {
            review_id: 89,
            url: `https://github.com/example/repo/pull/${sendPull}#pullrequestreview-89`,
            new_commits: 3,
        },
    });
    expect(sendReceipt.stored.action.result).toEqual({
        review_id: 89,
        url: `https://github.com/example/repo/pull/${sendPull}#pullrequestreview-89`,
        new_commits: 3,
    });
    expect(getCalls(sendAction).at(-1)?.body).toBe(
        JSON.stringify({ event: "APPROVE" }),
    );

    const forcePushPull = seedPullRequest({
        state: "open",
        headSha: "rebased-2",
        commits: ["rebased-1", "rebased-2"],
        reviews: [{ id: 90, state: "PENDING", commit_id: "old-sha" }],
    });
    const forcePushAction = await scheduleReview(forcePushPull, {
        event: "comment",
        body: "Reviewed before rebase.",
        new_commits_behavior: "send",
    });
    const forcePushReceipt = await deliver(forcePushAction);
    expect(forcePushReceipt.outcome).toEqual({
        status: "succeeded",
        result: {
            review_id: 90,
            url: `https://github.com/example/repo/pull/${forcePushPull}#pullrequestreview-90`,
            new_commits: 2,
        },
    });
});

test("recovers from a temporary GitHub failure and fails permanently on a locked pull request", async (): Promise<void> => {
    const retryPull = seedPullRequest({
        state: "open",
        headSha: "sha-1",
        commits: ["sha-1"],
        reviews: [{ id: 91, state: "PENDING", commit_id: "sha-1" }],
        failNextGetStatus: 503,
    });
    const retryAction = await scheduleReview(retryPull, {
        event: "approve",
        body: null,
    });
    const firstTry = await deliver(retryAction);
    expect(firstTry.outcome).toBe("retry");
    expect(firstTry.stored.action.status).toBe("scheduled");

    const secondTry = await deliver(retryAction);
    expect(secondTry.stored.action.status).toBe("succeeded");

    const lockedPull = seedPullRequest({
        state: "open",
        locked: true,
        headSha: "sha-1",
        commits: ["sha-1"],
        reviews: [{ id: 92, state: "PENDING", commit_id: "sha-1" }],
    });
    const lockedAction = await scheduleReview(lockedPull);
    const lockedReceipt = await deliver(lockedAction);
    expect(lockedReceipt.stored.action).toMatchObject({
        status: "failed",
        last_error: { code: "issue_locked" },
    });
});

test("finds the owner’s review on a later page and counts commits beyond the REST limit", async () => {
    const pull = seedPullRequest({
        state: "open",
        headSha: "sha-400",
        commits: Array.from({ length: 400 }, (_, index) => `sha-${index + 1}`),
        reviews: [
            ...Array.from({ length: 100 }, (_, index) => ({
                id: index + 1,
                state: "COMMENTED",
                commit_id: "sha-1",
            })),
            { id: 101, state: "PENDING", commit_id: "sha-280" },
        ],
    });
    const action = await scheduleReview(pull, {
        event: "comment",
        body: "Reviewed.",
        new_commits_behavior: "send",
    });
    const result = await deliver(action);
    expect(result.stored.action.result).toMatchObject({
        review_id: 101,
        new_commits: 120,
    });
    expect(
        getCalls(action).filter((call) => call.url.endsWith("/graphql")),
    ).toHaveLength(2);
    expect(getCalls(action).at(-1)?.body).toBe(
        JSON.stringify({ event: "COMMENT", body: "Reviewed." }),
    );
});

test("ignores delivery before the scheduled time without calling GitHub", async () => {
    const action = await scheduleReview(
        999,
        {},
        Math.floor(Date.now() / 1000) + 3600,
    );
    const receipt = await deliver(action);
    expect(receipt.outcome).toBeUndefined();
    expect(receipt.stored.action.status).toBe("scheduled");
    expect(getCalls(action)).toHaveLength(0);
});

test("ignores delivery when the store has no user without calling GitHub", async () => {
    const action = await scheduleReview(999, {}, 2, false);
    const receipt = await deliver(action);
    expect(receipt.outcome).toBeUndefined();
    expect(receipt.stored.action.status).toBe("scheduled");
    expect(getCalls(action)).toHaveLength(0);
});

test("an uncertain submission cannot send a later pending review on replay", async () => {
    const pull = seedPullRequest({
        state: "open",
        headSha: "sha-1",
        commits: ["sha-1"],
        reviews: [{ id: 200, state: "PENDING", commit_id: "sha-1" }],
        failSubmitStatus: 502,
    });
    const action = await scheduleReview(pull);
    expect((await deliver(action)).stored.action.status).toBe("processing");
    expect((await deliver(action)).outcome).toBeUndefined();
    expect(
        getCalls(action).filter((call) => call.method === "POST"),
    ).toHaveLength(1);
});

test("rechecks the pending review after a rate-limited submission", async () => {
    const pull = seedPullRequest({
        state: "open",
        headSha: "sha-1",
        commits: ["sha-1"],
        reviews: [{ id: 210, state: "PENDING", commit_id: "sha-1" }],
        failSubmitStatus: 429,
    });
    const action = await scheduleReview(pull);
    expect((await deliver(action)).stored.action.status).toBe("scheduled");
    expect((await deliver(action)).stored.action.status).toBe("succeeded");
    expect(
        getCalls(action).filter((call) => call.url.includes("/reviews?")),
    ).toHaveLength(2);
});
