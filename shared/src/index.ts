import type { ScheduledAction } from "./action";

export * from "./action";
export * from "./error";
export * from "./event";

export function publishHeaders(
    action: ScheduledAction,
    failureCallback: string,
) {
    return {
        "Content-Type": "application/json",
        "Upstash-Not-Before": String(action.send_at),
        "Upstash-Deduplication-Id": action.id,
        "Upstash-Retries": "3",
        "Upstash-Failure-Callback": failureCallback,
        "Upstash-Label": `sendlater,${action.type}`,
        "Upstash-Redact-Fields": "body",
    };
}
