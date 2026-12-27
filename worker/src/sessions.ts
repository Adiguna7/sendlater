import {
    type ErrorCode,
    type ErrorResponse,
    validateSession,
} from "@sendlater/shared";
import { GitHubError } from "./github";
import { exchangeTokens, type GitHubApp, getIdentity } from "./oauth";
import { hash } from "./storage";
import { getSessionUser, type UserStore } from "./user-store";

export interface SessionEnv extends GitHubApp {
    GITHUB_REDIRECT_URI: string;
    USERS: DurableObjectNamespace<UserStore>;
}

export function errorResponse(
    status: number,
    code: ErrorCode,
    message: string,
    param: string | null = null,
): Response {
    const body: ErrorResponse = {
        error: { type: "invalid_request_error", code, message, param },
    };
    return Response.json(body, { status });
}

function getBearerToken(request: Request): string | undefined {
    return /^Bearer (\S+)$/i.exec(
        request.headers.get("Authorization") ?? "",
    )?.[1];
}

export async function authenticate(
    request: Request,
    env: SessionEnv,
): Promise<{ user: string; store: DurableObjectStub<UserStore> } | undefined> {
    const token = getBearerToken(request);
    const user = token && getSessionUser(token);
    if (!user) return;
    const store = env.USERS.getByName(user);
    if (await store.getSession(token)) return { user, store };
}

export async function signIn(
    request: Request,
    env: SessionEnv,
): Promise<Response> {
    const input = validateSession(await request.json().catch(() => null));
    if ("error" in input) return Response.json(input, { status: 400 });
    if (input.redirect_uri !== env.GITHUB_REDIRECT_URI)
        return errorResponse(
            400,
            "validation_failed",
            "Invalid redirect URI.",
            "redirect_uri",
        );
    const tokens = await exchangeTokens(env, input);
    if (!tokens)
        return errorResponse(
            400,
            "validation_failed",
            "The authorization code is invalid or expired.",
            "code",
        );
    const identity = await getIdentity(tokens.access_token);
    const id = `usr_${(await hash(`github:${identity.id}`)).slice(0, 24)}`;
    const session = await env.USERS.getByName(id).createSession(
        identity.login,
        tokens,
    );
    return Response.json(session, { headers: { "Cache-Control": "no-store" } });
}

export async function signOut(
    request: Request,
    env: SessionEnv,
): Promise<Response> {
    const token = getBearerToken(request);
    const user = token && getSessionUser(token);
    if (!user || !(await env.USERS.getByName(user).signOut(token)))
        return errorResponse(
            401,
            "authentication_required",
            "A valid session is required.",
        );
    return new Response(null, { status: 204 });
}

export function sessionError(error: unknown): Response {
    if (error instanceof GitHubError && error.error)
        return Response.json({ error: error.error }, { status: error.status });
    return new Response(null, { status: 502 });
}
