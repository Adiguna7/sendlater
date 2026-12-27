import { z } from "zod";
import { type API_VERSION, type List, validate } from "./api";
import type { ActionError, ErrorResponse } from "./error";

const repository = z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/(?!\.{1,2}$)[a-zA-Z0-9._-]+$/);
const behavior = z.enum(["send", "skip"]);
const body = z.string().regex(/\S/);
const timestamp = z.int().nonnegative();

const common = {
    send_at: timestamp,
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

export type ActionInput = z.infer<typeof schema>;
export type ActionType = ActionInput["type"];

export interface Result {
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
    | { status: "succeeded"; result: Result[T] }
    | { status: "skipped"; skip_reason: SkipReason }
    | { status: "failed"; last_error: ActionError };
export type Cancellation = {
    status: "canceled";
    canceled_at: number;
    cancellation_reason: string | null;
};
type JobState<T extends ActionType> =
    { status: "scheduled" | "processing" } | Outcome<T> | Cancellation;

interface Action {
    id: string;
    object: "scheduled_action";
    api_version: typeof API_VERSION;
    user: string;
    created: number;
}

type EmptyState = {
    canceled_at: null;
    cancellation_reason: null;
    skip_reason: null;
    last_error: null;
    result: null;
};
type WithDefaults<State> = State extends unknown
    ? State & Omit<EmptyState, keyof State>
    : never;

export type ScheduledAction = {
    [T in ActionType]: Action &
        Extract<ActionInput, { type: T }> &
        WithDefaults<JobState<T>>;
}[ActionType];
export type ActionOf<T extends ActionType> = Extract<
    ScheduledAction,
    { type: T }
>;
export type ActionStatus = ScheduledAction["status"];
export type ActionList = List<ScheduledAction>;

export function validateAction(
    input: unknown,
    {
        now = Math.floor(Date.now() / 1000),
        maxDelaySeconds,
    }: { now?: number; maxDelaySeconds?: number } = {},
): ActionInput | ErrorResponse {
    const action = validate(schema, input);
    if ("error" in action) return action;
    const delay = action.send_at - now;
    if (
        delay <= 0 ||
        (maxDelaySeconds !== undefined && delay > maxDelaySeconds)
    ) {
        return {
            error: {
                type: "invalid_request_error",
                param: "send_at",
                code: delay <= 0 ? "send_at_in_past" : "send_at_too_far",
                message:
                    delay <= 0
                        ? "send_at must be in the future."
                        : "send_at exceeds the scheduling window.",
            },
        };
    }
    return action;
}

const actionId = z.string().regex(/^sa_[a-zA-Z0-9]{24}$/);
const delivery = z.strictObject({
    scheduled_action: actionId,
    user: z.string().regex(/^usr_[a-zA-Z0-9]{24}$/),
});
export type Delivery = z.infer<typeof delivery>;
export const validateDelivery = (input: unknown): Delivery | ErrorResponse =>
    validate(delivery, input);

const listQuery = z.strictObject({
    status: z
        .enum([
            "scheduled",
            "processing",
            "succeeded",
            "skipped",
            "failed",
            "canceled",
        ] satisfies ActionStatus[])
        .optional(),
    limit: z
        .union([
            z
                .string()
                .regex(/^[0-9]+$/)
                .transform(Number),
            z.number(),
        ])
        .pipe(z.int().positive())
        .optional(),
    starting_after: actionId.optional(),
});
export type ActionQuery = z.infer<typeof listQuery>;
export const validateActionQuery = (
    input: unknown,
): ActionQuery | ErrorResponse => validate(listQuery, input);
