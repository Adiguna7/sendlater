import { expect, test } from "bun:test";
import { githubClient } from "../src";

test("post a GitHub comment", async () => {
    const path = "/repos/owner/repo/issues/42/comments";
    const github = githubClient("test", async (url, init) => {
        expect(url).toBe(`https://api.github.com${path}`);
        expect(init.method).toBe("POST");
        expect(new Headers(init.headers).get("Authorization")).toBe(
            "Bearer test",
        );
        expect(init.body).toBe('{"body":"Hello"}');
        return Response.json({ id: 1 }, { status: 201 });
    });
    expect(
        await github(path, { method: "POST", body: { body: "Hello" } }),
    ).toEqual({ id: 1 });
});

for (const [status, message, code, retryable] of [
    [404, "Not found", "resource_not_found", false],
    [403, "Forbidden", "permission_denied", false],
    [403, "Issue is locked", "issue_locked", false],
    [422, "Body is required", "body_required", false],
    [422, "Invalid", "validation_failed", false],
    [403, "API rate limit exceeded", "rate_limited", true],
    [429, "Too many requests", "rate_limited", true],
] as const) {
    test(`GitHub ${status} ${message}`, async () => {
        const github = githubClient("test", async () =>
            Response.json({ message }, { status }),
        );
        await expect(github("/user")).rejects.toMatchObject({
            status,
            error: { code },
            retryable,
        });
    });
}
test("a transport failure or server error can be retried", async () => {
    for (const request of [
        async () => {
            throw Error("offline");
        },
        async () => new Response(null, { status: 502 }),
    ]) {
        await expect(
            githubClient("test", request)("/user"),
        ).rejects.toMatchObject({
            retryable: true,
            error: null,
        });
    }
});
