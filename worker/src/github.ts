import type { ActionError, ErrorCode } from "@sendlater/shared";

export class GitHubError extends Error {
    constructor(
        readonly error: ActionError | null,
        readonly retryable: boolean,
        readonly status: number,
    ) {
        super(error?.message ?? "GitHub is temporarily unavailable.");
    }
}

export function newGitHubError(
    status: number,
    code: ErrorCode,
    retryable = false,
): GitHubError {
    return new GitHubError(
        {
            type: "api_error",
            code,
            message: `GitHub request failed (${code}).`,
            param: null,
        },
        retryable,
        status,
    );
}

async function responseError(response: Response): Promise<GitHubError> {
    const { status, headers } = response;
    if (status >= 500 || status === 408)
        return new GitHubError(null, true, status);
    const body = (await response.json().catch(() => null)) as {
        message?: string;
        errors?: Array<{ field?: string; code?: string }>;
    } | null;
    const message = body?.message ?? "";
    if (
        status === 429 ||
        (status === 403 &&
            (headers.get("X-RateLimit-Remaining") === "0" ||
                headers.has("Retry-After") ||
                /rate limit/i.test(message)))
    )
        return newGitHubError(status, "rate_limited", true);
    if (status === 404) return newGitHubError(status, "resource_not_found");
    if (
        status === 423 ||
        ((status === 403 || status === 422) && /\blocked\b/i.test(message))
    )
        return newGitHubError(status, "issue_locked");
    if (status === 401)
        return newGitHubError(status, "github_reauthorization_required");
    if (status === 403) return newGitHubError(status, "permission_denied");
    if (
        status === 422 &&
        (/body.*(blank|required|missing)/i.test(message) ||
            (Array.isArray(body?.errors) &&
                body.errors.some(
                    (e) => e?.field === "body" && e.code === "missing_field",
                )))
    )
        return newGitHubError(status, "body_required");
    return newGitHubError(status, "validation_failed");
}

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

interface GitHubRequest {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
}

export type GitHubClient = <T>(
    path: `/${string}`,
    options?: GitHubRequest,
) => Promise<T>;

export function githubClient(
    token: string,
    request: RequestFn = fetch,
): GitHubClient {
    return async function github<T>(
        path: `/${string}`,
        options: GitHubRequest = {},
    ): Promise<T> {
        let response: Response;
        try {
            response = await request(`https://api.github.com${path}`, {
                method: options.method ?? "GET",
                redirect: "error",
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: "application/vnd.github+json",
                    "Content-Type": "application/json",
                    "User-Agent": "sendlater",
                },
                body: JSON.stringify(options.body),
            });
        } catch {
            throw new GitHubError(null, true, 0);
        }
        if (!response.ok) throw await responseError(response);
        if (response.status === 204) return undefined as T;
        return response.json() as Promise<T>;
    };
}
