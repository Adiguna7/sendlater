import { afterAll, beforeAll, expect, test } from "bun:test";
import {
    type ActionOf,
    API_VERSION,
    getId,
    type Outcome,
} from "@sendlater/shared";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

type Comment = ActionOf<"github_issue_comment">;
type Receipt = {
    outcome?: Outcome<"github_issue_comment"> | "retry";
    stored: { action: Comment; messageId: string };
};

let runtime: Miniflare;
const requests: Array<{
    method: string;
    url: string;
    auth: string | null;
    body: string;
}> = [];
const commentUrl = "https://github.com/example/repo/issues/1#issuecomment-123";

beforeAll(async () => {
    const config = await Bun.file(
        `${import.meta.dir}/../wrangler.jsonc`,
    ).json();
    const build = await Bun.build({
        entrypoints: [`${import.meta.dir}/fixtures/issue-comment-worker.ts`],
        external: ["cloudflare:workers"],
    });
    const script = build.outputs[0];
    if (!script) throw new Error("Failed to bundle the test Worker");
    runtime = new Miniflare(
        convertV4MiniflareOptions({
            script: await script.text(),
            modules: true,
            compatibilityDate: config.compatibility_date,
            compatibilityFlags: config.compatibility_flags,
            bindings: { ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") },
            durableObjects: {
                USERS: { className: "UserStore", useSQLite: true },
            },
            async outboundService(request): Promise<Response> {
                requests.push({
                    method: request.method,
                    url: request.url,
                    auth: request.headers.get("Authorization"),
                    body: await request.text(),
                });
                const number = new URL(request.url).pathname.split("/")[5];
                const count = requests.filter(
                    (r) =>
                        r.url === request.url &&
                        r.auth === request.headers.get("Authorization"),
                ).length;
                if (number === "5" && request.method === "GET" && count === 1) {
                    return new Response(null, { status: 503 });
                }
                if (request.method === "GET")
                    return Response.json({
                        state: number === "2" ? "closed" : "open",
                        locked: number === "3",
                        pull_request: number === "4" ? {} : undefined,
                    });
                if (number === "7") return new Response(null, { status: 502 });
                if (number === "8" && count === 1)
                    return Response.json({}, { status: 429 });
                if (number === "6")
                    return Response.json(
                        { message: "Issue is locked" },
                        { status: 403 },
                    );
                return Response.json(
                    { id: 123, html_url: commentUrl },
                    { status: 201 },
                );
            },
        }),
    );
    await runtime.ready;
});
afterAll(async () => {
    await runtime.dispose();
});

async function schedule(
    number: number,
    behavior: "send" | "skip" = "skip",
): Promise<Comment> {
    const action: Comment = {
        id: getId("sa"),
        object: "scheduled_action",
        api_version: API_VERSION,
        user: getId("usr"),
        created: 1,
        send_at: 2,
        metadata: {},
        type: "github_issue_comment",
        github_issue_comment: {
            repository: "example/repo",
            issue_number: number,
            body: "Thanks!\n\nLGTM.",
            closed_issue_behavior: behavior,
        },
        status: "scheduled",
        canceled_at: null,
        cancellation_reason: null,
        last_error: null,
        skip_reason: null,
        result: null,
    };
    const response = await fetch(await runtime.ready, {
        method: "PUT",
        body: JSON.stringify(action),
    });
    expect(response.status).toBe(204);
    return action;
}

async function deliver(action: Comment): Promise<Receipt> {
    const response = await fetch(await runtime.ready, {
        method: "POST",
        body: JSON.stringify(action),
    });
    expect(response.status).toBe(200);
    return response.json() as Promise<Receipt>;
}

function calls(action: Comment): typeof requests {
    return requests.filter((r) => r.auth === `Bearer token-${action.user}`);
}

test("posts exactly once across simultaneous and later deliveries", async () => {
    const action = await schedule(1);
    const results = await Promise.all([deliver(action), deliver(action)]);
    const success: Outcome<"github_issue_comment"> = {
        status: "succeeded",
        result: { comment_id: 123, url: commentUrl },
    };
    expect(results.map((r) => r.outcome)).toContainEqual(success);
    const replay = await deliver(action);
    expect(replay.outcome).toBeUndefined();
    expect(replay.stored).toMatchObject({
        action: { ...action, ...success },
        messageId: "message-id",
    });
    const auth = `Bearer token-${action.user}`;
    const url = "https://api.github.com/repos/example/repo/issues/1";
    expect(calls(action)).toEqual([
        { method: "GET", url, auth, body: "" },
        {
            method: "POST",
            url: `${url}/comments`,
            auth,
            body: JSON.stringify({ body: action.github_issue_comment.body }),
        },
    ]);
});

test("skips a closed issue unless the user chose send", async () => {
    const skip = await schedule(2);
    expect((await deliver(skip)).stored.action).toMatchObject({
        status: "skipped",
        skip_reason: "target_closed",
    });
    expect(calls(skip).map((r) => r.method)).toEqual(["GET"]);
    const send = await schedule(2, "send");
    expect((await deliver(send)).stored.action.status).toBe("succeeded");
    expect(calls(send).map((r) => r.method)).toEqual(["GET", "POST"]);
});

test("fails on a locked issue before posting or when GitHub locks it during delivery", async () => {
    for (const number of [3, 6]) {
        const action = await schedule(number);
        expect((await deliver(action)).stored.action).toMatchObject({
            status: "failed",
            last_error: { code: "issue_locked" },
        });
        expect(calls(action)).toHaveLength(number === 3 ? 1 : 2);
    }
});

test("posts to the conversation of a pull request", async () => {
    const action = await schedule(4);
    expect((await deliver(action)).stored.action.status).toBe("succeeded");
    expect(calls(action)[1]?.url).toBe(
        "https://api.github.com/repos/example/repo/issues/4/comments",
    );
});

test("a temporary GitHub failure leaves the action available for retry", async () => {
    const action = await schedule(5);
    expect((await deliver(action)).outcome).toBe("retry");
    expect((await deliver(action)).stored.action.status).toBe("succeeded");
    expect(calls(action).map((r) => r.method)).toEqual(["GET", "GET", "POST"]);
});

test("does not repeat a POST when the gateway loses the response", async () => {
    const action = await schedule(7);
    expect((await deliver(action)).stored.action.status).toBe("processing");
    expect((await deliver(action)).outcome).toBeUndefined();
    expect(calls(action).map((r) => r.method)).toEqual(["GET", "POST"]);
});

test("a rate-limited POST can be retried after checking the issue again", async () => {
    const action = await schedule(8);
    expect((await deliver(action)).stored.action.status).toBe("scheduled");
    expect((await deliver(action)).stored.action.status).toBe("succeeded");
    expect(calls(action).map((r) => r.method)).toEqual([
        "GET",
        "POST",
        "GET",
        "POST",
    ]);
});
