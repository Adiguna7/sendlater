import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ScheduledAction, Session } from "@sendlater/shared";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

let origin: string;
const callback = "https://example.extensions.allizom.org/";
const qstash: Array<{
    method: string;
    path: string;
    notBefore: string | null;
    failureCallback: string | null;
    body: string;
}> = [];
let runtime: Miniflare;
let alice: Session;
let bob: Session;

beforeAll(async () => {
    const config = await Bun.file(
        `${import.meta.dir}/../wrangler.jsonc`,
    ).json();
    const build = await Bun.build({
        entrypoints: [`${import.meta.dir}/../src/worker.ts`],
        external: ["cloudflare:workers"],
    });
    const script = build.outputs[0];
    if (!script) throw new Error("Failed to bundle the Worker");
    runtime = new Miniflare(
        convertV4MiniflareOptions({
            script: await script.text(),
            modules: true,
            compatibilityDate: config.compatibility_date,
            compatibilityFlags: config.compatibility_flags,
            bindings: {
                GITHUB_CLIENT_ID: "test-client",
                GITHUB_CLIENT_SECRET: "test-secret",
                GITHUB_REDIRECT_URI: callback,
                ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
                QSTASH_TOKEN: "test-qstash",
            },
            durableObjects: {
                USERS: { className: "UserStore", useSQLite: true },
            },
            async outboundService(request): Promise<Response> {
                const url = new URL(request.url);
                if (
                    url.href === "https://github.com/login/oauth/access_token"
                ) {
                    const code = new URLSearchParams(await request.text()).get(
                        "code",
                    );
                    return Response.json({
                        access_token: `access-${code}`,
                        refresh_token: `refresh-${code}`,
                        expires_in: 3600,
                        refresh_token_expires_in: 86400,
                    });
                }
                if (url.href === "https://api.github.com/user") {
                    const login = request.headers
                        .get("Authorization")
                        ?.split("access-")[1];
                    return Response.json({
                        login,
                        id: login === "alice" ? 1 : 2,
                    });
                }
                if (url.host === "qstash.upstash.io") {
                    if (
                        request.headers.get("Authorization") !==
                        "Bearer test-qstash"
                    )
                        return new Response(null, { status: 401 });
                    qstash.push({
                        method: request.method,
                        path: decodeURIComponent(url.pathname),
                        notBefore: request.headers.get("Upstash-Not-Before"),
                        failureCallback: request.headers.get(
                            "Upstash-Failure-Callback",
                        ),
                        body: await request.text(),
                    });
                    if (request.method === "POST")
                        return Response.json({
                            messageId: `msg_${qstash.length}`,
                        });
                    return Response.json({ cancelled: 1 });
                }
                throw new Error(`Unexpected external request ${url.href}`);
            },
        }),
    );
    origin = (await runtime.ready).origin;
    alice = await signIn("alice");
    bob = await signIn("bob");
});
afterAll(async () => {
    await runtime.dispose();
});

async function signIn(code: string): Promise<Session> {
    const response = await call("POST", "/v1/sessions", undefined, {
        code,
        redirect_uri: callback,
    });
    expect(response.status).toBe(200);
    return response.json() as Promise<Session>;
}

async function call(
    method: string,
    path: string,
    session?: Session,
    body?: unknown,
): Promise<Response> {
    const response = await runtime.dispatchFetch(`${origin}${path}`, {
        method,
        headers: session ? { Authorization: `Bearer ${session.token}` } : {},
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response as unknown as Response;
}

function comment(sendAt: number): unknown {
    return {
        type: "github_issue_comment",
        github_issue_comment: {
            repository: "example/repo",
            issue_number: 1,
            body: "LGTM.",
            closed_issue_behavior: "skip",
        },
        send_at: sendAt,
        metadata: {},
    };
}

async function schedule(sendAt: number): Promise<ScheduledAction> {
    const response = await call(
        "POST",
        "/v1/scheduled_actions",
        alice,
        comment(sendAt),
    );
    expect(response.status).toBe(200);
    return response.json() as Promise<ScheduledAction>;
}

function now(): number {
    return Math.floor(Date.now() / 1000);
}

test("replaces the QStash message on update and removes it on cancel", async () => {
    const sendAt = now() + 3600;
    const before = qstash.length;
    const action = await schedule(sendAt);
    expect(action).toMatchObject({ user: alice.user.id, status: "scheduled" });

    const updated = await call(
        "POST",
        `/v1/scheduled_actions/${action.id}`,
        alice,
        comment(sendAt + 60),
    );
    expect(await updated.json()).toMatchObject({
        id: action.id,
        created: action.created,
        send_at: sendAt + 60,
        status: "scheduled",
    });

    const canceled = await call(
        "POST",
        `/v1/scheduled_actions/${action.id}/cancel`,
        alice,
    );
    expect(await canceled.json()).toMatchObject({
        id: action.id,
        status: "canceled",
    });

    const publish = {
        method: "POST",
        path: `/v2/publish/${origin}/v1/deliveries`,
        failureCallback: `${origin}/v1/deliveries/failed`,
        body: JSON.stringify({
            scheduled_action: action.id,
            user: alice.user.id,
        }),
    };
    const first = `msg_${before + 1}`;
    const second = `msg_${before + 2}`;
    expect(qstash.slice(before)).toEqual([
        { ...publish, notBefore: String(sendAt) },
        { ...publish, notBefore: String(sendAt + 60) },
        {
            method: "DELETE",
            path: `/v2/messages/${first}`,
            notBefore: null,
            failureCallback: null,
            body: "",
        },
        {
            method: "DELETE",
            path: `/v2/messages/${second}`,
            notBefore: null,
            failureCallback: null,
            body: "",
        },
    ]);
});

test("hides an action from another user and leaves QStash untouched", async () => {
    const action = await schedule(now() + 3600);
    const before = qstash.length;
    const path = `/v1/scheduled_actions/${action.id}`;
    for (const response of [
        await call("GET", path, bob),
        await call("POST", path, bob, comment(now() + 7200)),
        await call("POST", `${path}/cancel`, bob),
    ]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
            error: { code: "action_not_found" },
        });
    }
    const list = await call("GET", "/v1/scheduled_actions", bob);
    expect(
        ((await list.json()) as { data: ScheduledAction[] }).data.map(
            (a) => a.id,
        ),
    ).not.toContain(action.id);
    expect(qstash.length).toBe(before);
    const own = await call("GET", path, alice);
    expect(await own.json()).toMatchObject({ status: "scheduled" });
});

test("refuses an update after the send time", async () => {
    const action = await schedule(now() + 1);
    await Bun.sleep(2100);
    const before = qstash.length;
    const response = await call(
        "POST",
        `/v1/scheduled_actions/${action.id}`,
        alice,
        comment(now() + 3600),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
        error: { code: "action_not_editable" },
    });
    const stored = await call(
        "GET",
        `/v1/scheduled_actions/${action.id}`,
        alice,
    );
    expect(await stored.json()).toEqual(action);
    expect(qstash.slice(before).map((r) => r.method)).toEqual([
        "POST",
        "DELETE",
    ]);
}, 10000);
