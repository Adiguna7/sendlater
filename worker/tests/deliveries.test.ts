import { afterAll, beforeAll, expect, test } from "bun:test";
import {
    type ActionOf,
    API_VERSION,
    getId,
    type ScheduledAction,
} from "@sendlater/shared";
import { SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

let runtime: Miniflare;
let origin: URL;
const calls: Array<{ method: string; url: string; auth: string | null }> = [];

beforeAll(async () => {
    const config = await Bun.file(
        `${import.meta.dir}/../wrangler.jsonc`,
    ).json();
    const build = await Bun.build({
        entrypoints: [`${import.meta.dir}/fixtures/delivery-worker.ts`],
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
            bindings: {
                ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
                GITHUB_CLIENT_ID: "test-client",
                GITHUB_CLIENT_SECRET: "test-secret",
                GITHUB_REDIRECT_URI: "https://example.extensions.allizom.org/",
                QSTASH_CURRENT_SIGNING_KEY: "current-key",
                QSTASH_NEXT_SIGNING_KEY: "next-key",
            },
            durableObjects: {
                USERS: { className: "UserStore", useSQLite: true },
            },
            async outboundService(request): Promise<Response> {
                const { pathname } = new URL(request.url);
                calls.push({
                    method: request.method,
                    url: request.url,
                    auth: request.headers.get("Authorization"),
                });
                if (pathname === "/repos/example/repo/issues/2")
                    return new Response(null, { status: 502 });
                if (pathname === "/repos/example/repo/pulls/3")
                    return Response.json({
                        state: "closed",
                        head: { sha: "head" },
                    });
                if (request.method === "GET")
                    return Response.json({ state: "open", locked: false });
                return Response.json(
                    { id: 123, html_url: "https://github.com/comment" },
                    { status: 201 },
                );
            },
        }),
    );
    origin = await runtime.ready;
});
afterAll(async () => {
    await runtime.dispose();
});

type Scheduled = Pick<
    ScheduledAction,
    | "id"
    | "object"
    | "api_version"
    | "user"
    | "created"
    | "send_at"
    | "metadata"
> & {
    status: "scheduled";
    result: null;
    skip_reason: null;
    last_error: null;
    canceled_at: null;
    cancellation_reason: null;
};

function scheduled(): Scheduled {
    return {
        id: getId("sa"),
        object: "scheduled_action",
        api_version: API_VERSION,
        user: getId("usr"),
        created: 1,
        send_at: 2,
        metadata: {},
        status: "scheduled",
        result: null,
        skip_reason: null,
        last_error: null,
        canceled_at: null,
        cancellation_reason: null,
    };
}

function comment(issue: number): ActionOf<"github_issue_comment"> {
    return {
        ...scheduled(),
        type: "github_issue_comment",
        github_issue_comment: {
            repository: "example/repo",
            issue_number: issue,
            body: "Private comment",
            closed_issue_behavior: "send",
        },
    };
}

function review(pull: number): ActionOf<"github_pull_request_review"> {
    return {
        ...scheduled(),
        type: "github_pull_request_review",
        github_pull_request_review: {
            repository: "example/repo",
            pull_number: pull,
            event: "approve",
            body: null,
            new_commits_behavior: "send",
        },
    };
}

async function schedule(action: ScheduledAction): Promise<void> {
    const response = await fetch(origin, {
        method: "PUT",
        body: JSON.stringify(action),
    });
    expect(response.status).toBe(204);
}

async function stored(action: ScheduledAction): Promise<ScheduledAction> {
    const url = new URL(origin);
    url.searchParams.set("user", action.user);
    url.searchParams.set("id", action.id);
    return (await fetch(url)).json() as Promise<ScheduledAction>;
}

async function signLikeQStash(
    body: string,
    url: string,
    key: string,
): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(body),
    );
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ body: Buffer.from(digest).toString("base64url") })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer("Upstash")
        .setSubject(url)
        .setIssuedAt(now)
        .setNotBefore(now)
        .setExpirationTime(now + 300)
        .setJti(crypto.randomUUID())
        .sign(new TextEncoder().encode(key));
}

async function post(
    path: string,
    body: string,
    key: string | null = "current-key",
): Promise<number> {
    const url = new URL(path, origin).href;
    const headers: Record<string, string> = {};
    if (key)
        headers["Upstash-Signature"] = await signLikeQStash(body, url, key);
    return (await fetch(url, { method: "POST", headers, body })).status;
}

function delivery(action: ScheduledAction): string {
    return JSON.stringify({ scheduled_action: action.id, user: action.user });
}

function callsFor(action: ScheduledAction): typeof calls {
    return calls.filter((c) => c.auth === `Bearer token-${action.user}`);
}

test("rejects a delivery without a valid signature", async () => {
    const action = comment(1);
    await schedule(action);
    expect(await post("/v1/deliveries", delivery(action), null)).toBe(401);
    expect(await post("/v1/deliveries", delivery(action), "other-key")).toBe(
        401,
    );
    expect((await stored(action)).status).toBe("scheduled");
    expect(callsFor(action)).toEqual([]);
});

test("runs nothing for a canceled action", async () => {
    const action: ScheduledAction = {
        ...scheduled(),
        type: "github_issue_comment",
        github_issue_comment: comment(1).github_issue_comment,
        status: "canceled",
        canceled_at: 1,
    };
    await schedule(action);
    expect(await post("/v1/deliveries", delivery(action))).toBe(200);
    expect((await stored(action)).status).toBe("canceled");
    expect(callsFor(action)).toEqual([]);
});

test("replies 200 with the final result of each action type", async () => {
    const posted = comment(1);
    const closed = review(3);
    await schedule(posted);
    await schedule(closed);
    expect(await post("/v1/deliveries", delivery(posted), "next-key")).toBe(
        200,
    );
    expect(await post("/v1/deliveries", delivery(closed))).toBe(200);
    expect(await stored(posted)).toMatchObject({
        status: "succeeded",
        result: { comment_id: 123, url: "https://github.com/comment" },
    });
    expect(await stored(closed)).toMatchObject({
        status: "skipped",
        skip_reason: "target_closed",
    });
});

test("replies 500 on a temporary error and fails the action when QStash gives up", async () => {
    const action = comment(2);
    await schedule(action);
    expect(await post("/v1/deliveries", delivery(action))).toBe(500);
    expect((await stored(action)).status).toBe("scheduled");
    const callback = JSON.stringify({
        status: 500,
        retried: 3,
        sourceBody: btoa(delivery(action)),
    });
    expect(await post("/v1/deliveries/failed", callback)).toBe(200);
    expect(await stored(action)).toMatchObject({
        status: "failed",
        last_error: { code: "delivery_failed" },
    });
});
