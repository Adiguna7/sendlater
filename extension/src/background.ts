import type {
    ActionList,
    ActionQuery,
    ErrorCode,
    ErrorResponse,
    ScheduledAction,
    Session,
    User,
} from "@sendlater/shared";
import type { Message } from "./index";

declare const process: { env: Record<string, string | undefined> };

type StoredSession = Pick<Session, "token" | "expires_at" | "user">;

function errorResponse(code: ErrorCode, message: string): ErrorResponse {
    return {
        error: { type: "invalid_request_error", code, message, param: null },
    };
}

function getApiUrl(path: `/${string}`): string {
    return `${process.env.SENDLATER_API_URL}${path}`;
}

async function getSession(): Promise<StoredSession | undefined> {
    const { session } = (await browser.storage.local.get("session")) as {
        session?: StoredSession;
    };
    if (!session) return undefined;
    if (session.expires_at <= Math.floor(Date.now() / 1000)) {
        await browser.storage.local.remove("session");
        return undefined;
    }
    return session;
}

async function getRequestCode(
    redirectUri: string,
): Promise<string | undefined> {
    const state = crypto.randomUUID();
    const authorize = new URL("https://github.com/login/oauth/authorize");
    authorize.search = new URLSearchParams({
        client_id: process.env.SENDLATER_GITHUB_CLIENT_ID ?? "",
        redirect_uri: redirectUri,
        state,
    }).toString();
    const response = new URL(
        await browser.identity.launchWebAuthFlow({
            url: authorize.href,
            interactive: true,
        }),
    );
    if (response.searchParams.get("state") !== state) return undefined;
    return response.searchParams.get("code") ?? undefined;
}

async function signIn(): Promise<User | ErrorResponse> {
    const redirectUri = browser.identity.getRedirectURL();
    const code = await getRequestCode(redirectUri);
    if (!code)
        return errorResponse(
            "validation_failed",
            "GitHub sign-in did not return a matching state.",
        );
    const response = await fetch(getApiUrl("/v1/sessions"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, redirect_uri: redirectUri }),
    });
    if (!response.ok) return (await response.json()) as ErrorResponse;
    const { token, expires_at, user } = (await response.json()) as Session;
    await browser.storage.local.set({
        session: { token, expires_at, user } satisfies StoredSession,
    });
    return user;
}

async function signOut(): Promise<{ ok: true }> {
    const session = await getSession();
    if (session)
        await fetch(getApiUrl("/v1/sessions/current"), {
            method: "DELETE",
            headers: { Authorization: `Bearer ${session.token}` },
        });
    await browser.storage.local.remove("session");
    return { ok: true };
}

async function callApi<T>(
    path: `/${string}`,
    method: "GET" | "POST",
    body?: unknown,
): Promise<T | ErrorResponse> {
    const session = await getSession();
    if (!session)
        return errorResponse(
            "authentication_required",
            "Sign in with GitHub to continue.",
        );
    try {
        const response = await fetch(getApiUrl(path), {
            method,
            headers: {
                Authorization: `Bearer ${session.token}`,
                "Content-Type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (response.status === 401) {
            await browser.storage.local.remove("session");
            return errorResponse(
                "authentication_required",
                "Your session expired. Sign in with GitHub again.",
            );
        }
        return (await response.json()) as T | ErrorResponse;
    } catch {
        return errorResponse(
            "validation_failed",
            "The sendlater API is unavailable. Try again later.",
        );
    }
}

function getActionPath(id: string): `/${string}` {
    return `/v1/scheduled_actions/${encodeURIComponent(id)}`;
}

function listActions(
    query: ActionQuery = {},
): Promise<ActionList | ErrorResponse> {
    const search = new URLSearchParams(
        Object.entries(query).map(([key, value]): [string, string] => [
            key,
            String(value),
        ]),
    ).toString();
    return callApi(`/v1/scheduled_actions${search ? `?${search}` : ""}`, "GET");
}

async function getCurrentUser(): Promise<User | ErrorResponse> {
    const session = await getSession();
    if (!session)
        return errorResponse(
            "authentication_required",
            "Sign in with GitHub to continue.",
        );
    return session.user;
}

browser.runtime.onMessage.addListener(
    (message: Message): Promise<unknown> | undefined => {
        if (message.type === "sign_in") return signIn();
        if (message.type === "sign_out") return signOut();
        if (message.type === "current_user") return getCurrentUser();
        if (message.type === "schedule")
            return callApi<ScheduledAction>(
                "/v1/scheduled_actions",
                "POST",
                message.action,
            );
        if (message.type === "update")
            return callApi<ScheduledAction>(
                getActionPath(message.id),
                "POST",
                message.action,
            );
        if (message.type === "cancel")
            return callApi<ScheduledAction>(
                `${getActionPath(message.id)}/cancel`,
                "POST",
            );
        if (message.type === "list") return listActions(message.query);
        return undefined;
    },
);
