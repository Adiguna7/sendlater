import type {
    ActionEvent,
    ActionOf,
    ActionType,
    ErrorResponse,
    StoredAction,
} from "@sendlater/shared";

export interface Settings {
    qstash_token: string;
    qstash_region_url: string;
    worker_url: string;
    ntfy_topic: string;
}

export type ActionInput = {
    [T in ActionType]: Pick<
        ActionOf<T>,
        "type" | "send_at" | (T & keyof ActionOf<T>)
    >;
}[ActionType];

export type Message =
    | { type: "schedule"; action: ActionInput }
    | { type: "update"; id: string; action: ActionInput }
    | { type: "cancel"; id: string }
    | { type: "list" }
    | { type: "test_settings"; settings: Settings };

export type MessageResponse<M extends Message> =
    | ErrorResponse
    | (M extends { type: "list" }
          ? { actions: StoredAction[]; events: ActionEvent[] }
          : M extends { type: "test_settings" }
            ? { ok: true }
            : { event: ActionEvent });
