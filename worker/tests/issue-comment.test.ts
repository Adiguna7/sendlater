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
                if (request.method === "GET")
                    return Response.json({
                        state: "open",
                        locked: number === "3",
                    });
                if (number === "6")
                    return Response.json(
                        { message: "Issue is locked" },
                        { status: 403 },
                    );
                if (number === "7") return new Response(null, { status: 502 });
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

async function schedule(number: number): Promise<Comment> {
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
            closed_issue_behavior: "skip",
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

test("does not repeat a POST when the gateway loses the response", async () => {
    const action = await schedule(7);
    expect((await deliver(action)).stored.action.status).toBe("processing");
    expect((await deliver(action)).outcome).toBeUndefined();
    expect(calls(action).map((r) => r.method)).toEqual(["GET", "POST"]);
});
