import { z } from "zod";
import type { ActionError, ErrorResponse } from "./error";

export const API_VERSION = "2026-12-27";

export function newId<P extends "sa" | "evt">(prefix: P): `${P}_${string}` {
    const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let id = "";
    while (id.length < 24) {
        for (const byte of crypto.getRandomValues(new Uint8Array(24))) {
            if (byte < 248) id += alphabet.charAt(byte % alphabet.length);
            if (id.length === 24) break;
        }
    }
    return `${prefix}_${id}`;
}

const repository = z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/(?!\.{1,2}$)[a-zA-Z0-9._-]+$/);
const behavior = z.enum(["send", "skip"]);
const body = z.string().regex(/\S/);
const timestamp = z.int().nonnegative();

const common = {
    id: z.string().regex(/^sa_[A-Za-z0-9]{24}$/),
    object: z.literal("scheduled_action"),
    api_version: z.literal(API_VERSION),
    send_at: timestamp,
    status: z.literal("scheduled"),
    created: timestamp,
    canceled_at: z.null(),
    cancellation_reason: z.null(),
    skip_reason: z.null(),
    last_error: z.null(),
    result: z.null(),
    delivery: z.strictObject({
        provider: z.literal("qstash"),
        message_id: z.string().regex(/\S/).nullable(),
    }),
    metadata: z.record(z.string(), z.string()),
};

const schema = z.discriminatedUnion("type", [
    z.strictObject({
        ...common,
        type: z.literal("github_issue_comment"),
        github_issue_comment: z.strictObject({
            repository,
            issue_number: z.int().positive(),
            body,
            closed_issue_behavior: behavior,
        }),
    }),
    z.strictObject({
        ...common,
        type: z.literal("github_pull_request_review"),
        github_pull_request_review: z.strictObject({
            repository,
            pull_number: z.int().positive(),
            event: z.enum(["comment", "approve", "request_changes"]),
            body: body.nullable(),
            new_commits_behavior: behavior,
        }),
    }),
]);

export type ScheduledAction = z.infer<typeof schema>;
export type ActionType = ScheduledAction["type"];
export type ActionOf<T extends ActionType> = Extract<
    ScheduledAction,
    { type: T }
>;
export interface ResultByType {
    github_issue_comment: { comment_id: number; url: string };
    github_pull_request_review: {
        review_id: number;
        url: string;
        new_commits: number;
    };
}
export type SkipReason =
    "target_closed" | "pending_review_not_found" | "new_commits";
export type Outcome<T extends ActionType = ActionType> =
    | { status: "succeeded"; result: ResultByType[T] }
    | { status: "skipped"; skip_reason: SkipReason }
    | { status: "failed"; last_error: ActionError };
export type Cancellation = {
    status: "canceled";
    canceled_at: number;
    cancellation_reason: string | null;
};
type Lifecycle<T extends ActionType> =
    { status: "scheduled" | "processing" } | Outcome<T> | Cancellation;

type StateFields = Pick<
    ScheduledAction,
    | "status"
    | "canceled_at"
    | "cancellation_reason"
    | "skip_reason"
    | "last_error"
    | "result"
>;
type WithDefaults<State> = State extends unknown
    ? State & Omit<StateFields, keyof State>
    : never;

export type StoredAction = {
    [T in ActionType]: Omit<ActionOf<T>, keyof StateFields> &
        WithDefaults<Lifecycle<T>>;
}[ActionType];
export type ActionStatus = StoredAction["status"];

export function validateAction(
    input: unknown,
    phase: "schedule" | "delivery" = "schedule",
    now = Math.floor(Date.now() / 1000),
): ScheduledAction | ErrorResponse {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        if (!issue) throw parsed.error;
        const path =
            issue.code === "unrecognized_keys"
                ? [...issue.path, issue.keys[0]]
                : issue.path;
        const param = path.length ? path.join(".") : null;
        const missingBody = param === "github_issue_comment.body";
        return {
            error: {
                type: "invalid_request_error",
                code: missingBody ? "body_required" : "validation_failed",
                message: missingBody
                    ? "A comment body is required."
                    : `Invalid ${param ?? "scheduled_action"}.`,
                param,
            },
        };
    }
    if (phase === "schedule" && parsed.data.send_at <= now) {
        return {
            error: {
                type: "invalid_request_error",
                code: "send_at_in_past",
                message: "send_at must be in the future.",
                param: "send_at",
            },
        };
    }
    return parsed.data;
}
