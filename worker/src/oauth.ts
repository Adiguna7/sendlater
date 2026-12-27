import type { SessionRequest } from "@sendlater/shared";
import { GitHubError, githubClient, newGitHubError } from "./github";
import type { GitHubTokens } from "./storage";

export interface GitHubApp {
    GITHUB_CLIENT_ID: string;
    GITHUB_CLIENT_SECRET: string;
}

interface GitHubIdentity {
    id: number;
    login: string;
}

interface TokenResponse {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_token_expires_in: number;
    error?: string;
}

export async function exchangeTokens(
    app: GitHubApp,
    grant:
        | SessionRequest
        | { grant_type: "refresh_token"; refresh_token: string },
): Promise<GitHubTokens | null> {
    const now = Math.floor(Date.now() / 1000);
    const response = await fetch(
        "https://github.com/login/oauth/access_token",
        {
            method: "POST",
            headers: { Accept: "application/json", "User-Agent": "sendlater" },
            body: new URLSearchParams({
                client_id: app.GITHUB_CLIENT_ID,
                client_secret: app.GITHUB_CLIENT_SECRET,
                ...grant,
            }),
            redirect: "error",
            signal: AbortSignal.timeout(8000),
        },
    );
    if (response.status >= 500 || response.status === 429)
        throw new GitHubError(null, true, response.status);
    const data = await response.json<TokenResponse>();
    if (
        data.error === "bad_verification_code" ||
        data.error === "bad_refresh_token" ||
        data.error === "expired_token" ||
        data.error === "invalid_grant"
    )
        return null;
    if (
        !response.ok ||
        data.error ||
        typeof data.access_token !== "string" ||
        !data.access_token ||
        typeof data.refresh_token !== "string" ||
        !data.refresh_token ||
        !Number.isSafeInteger(data.expires_in) ||
        data.expires_in <= 0 ||
        !Number.isSafeInteger(data.refresh_token_expires_in) ||
        data.refresh_token_expires_in <= 0
    )
        throw new GitHubError(null, true, response.status);
    return {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        access_expires_at: now + data.expires_in,
        refresh_expires_at: now + data.refresh_token_expires_in,
    };
}

export async function getIdentity(
    accessToken: string,
): Promise<GitHubIdentity> {
    const identity = await githubClient(accessToken)<GitHubIdentity>("/user");
    if (
        !Number.isSafeInteger(identity.id) ||
        identity.id <= 0 ||
        typeof identity.login !== "string" ||
        !identity.login
    )
        throw newGitHubError(401, "github_reauthorization_required");
    return identity;
}

export async function revokeToken(
    app: GitHubApp,
    token: string,
): Promise<void> {
    const credentials = btoa(
        `${app.GITHUB_CLIENT_ID}:${app.GITHUB_CLIENT_SECRET}`,
    );
    const response = await fetch(
        `https://api.github.com/applications/${app.GITHUB_CLIENT_ID}/token`,
        {
            method: "DELETE",
            headers: {
                Authorization: `Basic ${credentials}`,
                Accept: "application/vnd.github+json",
                "Content-Type": "application/json",
                "User-Agent": "sendlater",
            },
            body: JSON.stringify({ access_token: token }),
            redirect: "error",
            signal: AbortSignal.timeout(8000),
        },
    );
    if (!response.ok && response.status !== 404)
        throw new GitHubError(null, true, response.status);
}
