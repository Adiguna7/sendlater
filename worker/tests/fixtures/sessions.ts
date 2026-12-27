import { getId, type Session } from "@sendlater/shared";
import { authenticate, newUserTokenProvider, type SessionEnv } from "../../src";
import worker, { UserStore } from "../../src/worker";

export { UserStore };

const callback = "https://example.extensions.allizom.org/";
const refreshes = new Set<string>();
const revoked = new Set<string>();
const notifications: string[] = [];

function check(ok: unknown, reason: string): asserts ok {
    if (!ok) throw new Error(reason);
}

globalThis.fetch = async (input, init): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === "https://github.com/login/oauth/access_token") {
        const form = new URLSearchParams(await request.text());
        check(form.get("client_secret") === "test-secret", "OAuth credentials");
        const refresh = form.get("refresh_token");
        const code = form.get("code");
        if (refresh) {
            check(form.get("grant_type") === "refresh_token", "refresh grant");
            check(!refreshes.has(refresh), "reused refresh token");
            refreshes.add(refresh);
            if (refresh === "refresh-bob")
                return Response.json({ error: "bad_refresh_token" });
        } else {
            check(form.get("redirect_uri") === callback, "OAuth callback");
        }
        const login = refresh ? "rotated" : code;
        return Response.json({
            access_token: `access-${login}`,
            refresh_token: `refresh-${login}`,
            expires_in: refresh ? 3600 : 1,
            refresh_token_expires_in: 86400,
        });
    }
    if (url.href === "https://api.github.com/user") {
        const login = request.headers.get("Authorization")?.split("access-")[1];
        return Response.json({ login, id: login === "alice" ? 1 : 2 });
    }
    if (
        url.href === "https://api.github.com/applications/test-client/token" &&
        request.method === "DELETE"
    ) {
        check(
            request.headers.get("Authorization") ===
                `Basic ${btoa("test-client:test-secret")}`,
            "revocation credentials",
        );
        revoked.add(
            (await request.json<{ access_token: string }>()).access_token,
        );
        return new Response(null, { status: 204 });
    }
    if (url.href === "https://ntfy.sh/test-topic") {
        notifications.push(await request.text());
        return new Response();
    }
    throw new Error("Unexpected external request");
};

async function login(env: SessionEnv, code: string): Promise<Session> {
    const response = await worker.fetch(
        new Request("https://example.org/v1/sessions", {
            method: "POST",
            body: JSON.stringify({ code, redirect_uri: callback }),
        }),
        env,
    );
    check(response.ok, "sign in");
    const body = await response.text();
    check(
        !body.includes("access-") && !body.includes("refresh-"),
        "credentials exposed",
    );
    return JSON.parse(body);
}

function logout(token: string): Request {
    return new Request("https://example.org/v1/sessions/current", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
    });
}

export default {
    async fetch(_request: Request, env: SessionEnv): Promise<Response> {
        const mismatch = await worker.fetch(
            new Request("https://example.org/v1/sessions", {
                method: "POST",
                body: JSON.stringify({
                    code: "alice",
                    redirect_uri: "https://other.example.org/",
                }),
            }),
            env,
        );
        check(mismatch.status === 400, "redirect mismatch");
        const alice = await login(env, "alice");
        check(
            Math.abs(
                alice.expires_at - Math.floor(Date.now() / 1000) - 90 * 86400,
            ) < 5,
            "90 day session",
        );
        const bob = await login(env, "bob");
        const a = env.USERS.getByName(alice.user.id);
        const b = env.USERS.getByName(bob.user.id);
        check(!(await b.getSession(alice.token)), "other user session");
        const forged = alice.token.replace(alice.user.id, bob.user.id);
        check(
            (await worker.fetch(logout(forged), env)).status === 401,
            "forged owner",
        );
        await b.putUser({ ...bob.user, notification_topic: "test-topic" });
        const id = getId("sa");
        await b.putAction(
            {
                id,
                user: bob.user.id,
                object: "scheduled_action",
                api_version: "2026-12-27",
                created: 1,
                send_at: 2,
                status: "scheduled",
                result: null,
                skip_reason: null,
                canceled_at: null,
                cancellation_reason: null,
                last_error: null,
                metadata: {},
                type: "github_issue_comment",
                github_issue_comment: {
                    body: "private comment",
                    repository: "owner/repo",
                    issue_number: 1,
                    closed_issue_behavior: "send",
                },
            },
            null,
        );
        await new Promise((resolve) => setTimeout(resolve, 1100));
        check(await authenticate(logout(alice.token), env), "valid session");
        check(
            ((await a.getSession(alice.token))?.expires_at ?? 0) >
                alice.expires_at,
            "session renewal",
        );

        const tokens = await Promise.all([
            newUserTokenProvider(env.USERS, getId("sa")).getToken(
                alice.user.id,
            ),
            newUserTokenProvider(env.USERS, getId("sa")).getToken(
                alice.user.id,
            ),
        ]);
        check(
            tokens.every((token) => token === "access-rotated") &&
                refreshes.size === 1,
            "concurrent refresh",
        );

        const error = await newUserTokenProvider(env.USERS, id)
            .getToken(bob.user.id)
            .catch((e) => e.error?.code);
        check(
            error === "github_reauthorization_required",
            "revoked authorization",
        );
        await newUserTokenProvider(env.USERS, id)
            .getToken(bob.user.id)
            .catch(() => null);
        const action = (await b.getAction(id))?.action;
        check(
            action?.status === "failed" && action.last_error.code === error,
            "failed action",
        );
        check(
            notifications.length === 1 &&
                notifications[0]?.includes(id) &&
                !notifications[0].includes("private comment"),
            "safe notification",
        );

        check(
            (await worker.fetch(logout(alice.token), env)).status === 204,
            "sign out",
        );
        check(
            !(await a.getSession(alice.token)) && revoked.has("access-rotated"),
            "session and token revoked",
        );
        check(
            (await worker.fetch(logout(alice.token), env)).status === 401,
            "replayed session",
        );
        const signedInAgain = await login(env, "bob");
        check(
            signedInAgain.user.id === bob.user.id &&
                signedInAgain.user.notification_topic === "test-topic",
            "user settings",
        );
        return new Response("Session flow passed");
    },
};
