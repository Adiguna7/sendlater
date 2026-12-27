import {
    type ActionType,
    API_VERSION,
    type Cancellation,
    newId,
    type Outcome,
    type ResultByType,
} from "./action";

type Change = Outcome | Cancellation | { status: "scheduled" };
type EventName<S extends Change["status"]> = S extends "scheduled"
    ? "created" | "updated"
    : S;

export type ActionEvent<C extends Change = Change> = C extends Change
    ? {
          id: string;
          object: "event";
          api_version: typeof API_VERSION;
          type: `scheduled_action.${EventName<C["status"]>}`;
          created: number;
          data: { object: { id: string } & C };
      }
    : never;

function eventResult(result: ResultByType[ActionType]) {
    const { url } = result;
    if ("review_id" in result)
        return {
            review_id: result.review_id,
            url,
            new_commits: result.new_commits,
        };
    return { comment_id: result.comment_id, url };
}

export function createEvent(
    id: string,
    change: Outcome | Cancellation | { status: "created" | "updated" },
): ActionEvent {
    const base = {
        id: newId("evt"),
        object: "event",
        api_version: API_VERSION,
        created: Math.floor(Date.now() / 1000),
    } as const;
    switch (change.status) {
        case "created":
        case "updated":
            return {
                ...base,
                type: `scheduled_action.${change.status}`,
                data: { object: { id, status: "scheduled" } },
            };
        case "canceled":
            return {
                ...base,
                type: "scheduled_action.canceled",
                data: {
                    object: {
                        id,
                        status: change.status,
                        canceled_at: change.canceled_at,
                        cancellation_reason: change.cancellation_reason,
                    },
                },
            };
        case "succeeded":
            return {
                ...base,
                type: "scheduled_action.succeeded",
                data: {
                    object: {
                        id,
                        status: change.status,
                        result: eventResult(change.result),
                    },
                },
            };
        case "failed":
            return {
                ...base,
                type: "scheduled_action.failed",
                data: {
                    object: {
                        id,
                        status: change.status,
                        last_error: change.last_error,
                    },
                },
            };
        case "skipped":
            return {
                ...base,
                type: "scheduled_action.skipped",
                data: {
                    object: {
                        id,
                        status: change.status,
                        skip_reason: change.skip_reason,
                    },
                },
            };
    }
}
