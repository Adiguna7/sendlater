import { expect, test } from "bun:test";
import {
    createEvent,
    newId,
    publishHeaders,
    type ScheduledAction,
    validateAction,
} from "../src";

const common = {
    id: "sa_4Kx9mP2vQ8rT1nZ7wY3bL6cD",
    object: "scheduled_action",
    api_version: "2026-12-27",
    send_at: 1798423200,
    status: "scheduled",
    created: 1798380600,
    canceled_at: null,
    cancellation_reason: null,
    skip_reason: null,
    last_error: null,
    result: null,
    delivery: {
        provider: "qstash",
        message_id: "msg_26hZCxZCuWyyTWPmSVBrNC1RAD",
    },
    metadata: {},
} as const;

const comment = {
    ...common,
    type: "github_issue_comment",
    github_issue_comment: {
        repository: "Adiguna7/sendlater",
        issue_number: 512,
        body: "Thanks. LGTM after the retry fix.",
        closed_issue_behavior: "skip",
    },
} satisfies ScheduledAction;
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
} satisfies ScheduledAction;

for (const action of [comment, review]) {
    test(`schedule and deliver ${action.type}`, () => {
        expect(validateAction(action, "schedule", common.created)).toEqual(
            action,
        );
        const pending: ScheduledAction = {
            ...action,
            id: newId("sa"),
            delivery: { provider: "qstash", message_id: null },
        };
        expect(pending.id).toMatch(/^sa_[a-zA-Z0-9]{24}$/);
        expect(validateAction(pending, "schedule", common.created)).toEqual(
            pending,
        );
        expect(
            validateAction(
                JSON.parse(JSON.stringify(pending)),
                "delivery",
                common.send_at + 1,
            ),
        ).toEqual(pending);
        expect(publishHeaders(pending, "https://ntfy.sh/topic")).toEqual({
            "Content-Type": "application/json",
            "Upstash-Not-Before": "1798423200",
            "Upstash-Deduplication-Id": pending.id,
            "Upstash-Retries": "3",
            "Upstash-Failure-Callback": "https://ntfy.sh/topic",
            "Upstash-Label": `sendlater,${action.type}`,
            "Upstash-Redact-Fields": "body",
        });
    });
}

const wrong: Record<string, unknown> = {
    id: "sa_bad",
    object: "event",
    api_version: "2025-12-27",
    type: "github_review",
    send_at: 0.25,
    status: "succeeded",
    created: -1,
    canceled_at: 42,
    cancellation_reason: "edit",
    skip_reason: "target_closed",
    last_error: {},
    result: {},
    delivery: null,
    "delivery.provider": "other",
    "delivery.message_id": "",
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
        expect(validateAction(bad, "schedule", common.created)).toMatchObject({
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
test("reject a second payload", () => {
    expect(
        validateAction(
            {
                ...comment,
                github_pull_request_review: review.github_pull_request_review,
            },
            "schedule",
            common.created,
        ),
    ).toMatchObject({ error: { param: "github_pull_request_review" } });
});
test("send_at must be strictly in the future", () => {
    for (const now of [common.send_at, common.send_at + 1]) {
        expect(validateAction(comment, "schedule", now)).toEqual({
            error: {
                type: "invalid_request_error",
                code: "send_at_in_past",
                message: "send_at must be in the future.",
                param: "send_at",
            },
        });
    }
});

test("success event contains the result without the comment text", () => {
    const result = {
        comment_id: 2551234567,
        url: "https://github.com/Adiguna7/sendlater/issues/512#issuecomment-2551234567",
    };
    const change = {
        ...comment,
        status: "succeeded",
        result: { ...result, body: "private text" },
    } as const;
    expect(createEvent(comment.id, change)).toEqual({
        id: expect.stringMatching(/^evt_[a-zA-Z0-9]{24}$/),
        object: "event",
        api_version: common.api_version,
        type: "scheduled_action.succeeded",
        created: expect.any(Number),
        data: { object: { id: comment.id, status: "succeeded", result } },
    });
});

test("event names match the action lifecycle", () => {
    for (const status of ["created", "updated"] as const) {
        const event = createEvent(review.id, { status });
        expect(event.type).toBe(`scheduled_action.${status}`);
        expect(event.data.object).toEqual({
            id: review.id,
            status: "scheduled",
        });
    }
    for (const change of [
        {
            status: "canceled",
            canceled_at: common.created,
            cancellation_reason: null,
        },
        { status: "skipped", skip_reason: "new_commits" },
        {
            status: "failed",
            last_error: {
                type: "api_error",
                code: "permission_denied",
                message: "Forbidden",
                param: null,
            },
        },
        {
            status: "succeeded",
            result: {
                review_id: 42,
                url: "https://github.com/owner/repo/pull/498",
                new_commits: 2,
            },
        },
    ] as const) {
        const event = createEvent(review.id, change);
        expect(event.type).toBe(`scheduled_action.${change.status}`);
        expect(event.data.object).toEqual({ id: review.id, ...change });
    }
});
