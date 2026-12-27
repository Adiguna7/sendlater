import { expect, test } from "bun:test";
import {
    type ActionInput,
    validateAction,
    validateActionQuery,
    validateDelivery,
    validateSession,
    validateUser,
} from "../src";

const now = 1798380600;
const common = { send_at: 1798423200, metadata: {} };

const comment = {
    ...common,
    type: "github_issue_comment",
    github_issue_comment: {
        repository: "Adiguna7/sendlater",
        issue_number: 512,
        body: "Thanks. LGTM after the retry fix.",
        closed_issue_behavior: "skip",
    },
} satisfies ActionInput;
const review = {
    ...common,
    type: "github_pull_request_review",
    github_pull_request_review: {
        repository: "Adiguna7/sendlater",
        pull_number: 498,
        event: "comment",
        body: null,
        new_commits_behavior: "send",
    },
} satisfies ActionInput;

for (const action of [comment, review]) {
    test(`accept ${action.type}`, () =>
        expect(validateAction(action, { now })).toEqual(action));
}

const wrong: Record<string, unknown> = {
    user: "usr_2Bc4De6Fg8Hi1Jk3Lm5No7Pq",
    type: "github_review",
    send_at: 1.5,
    metadata: [],
    "metadata.key": 42,
    github_issue_comment: null,
    "github_issue_comment.repository": "owner/..",
    "github_issue_comment.issue_number": 0,
    "github_issue_comment.body": "  ",
    "github_issue_comment.closed_issue_behavior": "ignore",
    github_pull_request_review: null,
    "github_pull_request_review.repository": "owner",
    "github_pull_request_review.pull_number": 1.2,
    "github_pull_request_review.event": "accept",
    "github_pull_request_review.body": false,
    "github_pull_request_review.new_commits_behavior": "ignore",
};
for (const [param, value] of Object.entries(wrong)) {
    test(`reject invalid ${param}`, () => {
        const action = param.startsWith("github_pull_request_review")
            ? review
            : comment;
        const [key, field] = param.split(".");
        if (!key) throw Error("Missing test field");
        const bad = field
            ? {
                  ...action,
                  [key]: { ...Reflect.get(action, key), [field]: value },
              }
            : { ...action, [key]: value };
        expect(validateAction(bad, { now })).toMatchObject({
            error: {
                type: "invalid_request_error",
                param,
                code:
                    param === "github_issue_comment.body"
                        ? "body_required"
                        : "validation_failed",
            },
        });
    });
}

test("reject send times outside the scheduling window", () => {
    for (const [send_at, code] of [
        [now - 1, "send_at_in_past"],
        [now, "send_at_in_past"],
        [now + 61, "send_at_too_far"],
    ] as const) {
        expect(
            validateAction(
                { ...comment, send_at },
                { now, maxDelaySeconds: 60 },
            ),
        ).toMatchObject({ error: { code, param: "send_at" } });
    }
});

for (const [validator, input, param] of [
    [
        validateSession,
        { code: "", redirect_uri: "https://example.org/" },
        "code",
    ],
    [validateSession, { code: "ok", redirect_uri: "invalid" }, "redirect_uri"],
    [
        validateUser,
        { notification_topic: "invalid/topic" },
        "notification_topic",
    ],
    [validateDelivery, { scheduled_action: "invalid" }, "scheduled_action"],
    [validateActionQuery, { limit: "0" }, "limit"],
    [validateActionQuery, { starting_after: "invalid" }, "starting_after"],
    [validateActionQuery, { status: "invalid" }, "status"],
] as const) {
    test(`reject invalid ${param}`, () =>
        expect(validator(input)).toMatchObject({ error: { param } }));
}
