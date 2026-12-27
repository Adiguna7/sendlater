import type {
    ActionInput,
    ActionList,
    ActionQuery,
    ErrorResponse,
    ScheduledAction,
    User,
    UserRequest,
} from "@sendlater/shared";

export type Message =
    | { type: "sign_in" }
    | { type: "sign_out" }
    | { type: "current_user" }
    | { type: "update_user"; settings: UserRequest }
    | { type: "test_notification" }
    | { type: "schedule"; action: ActionInput }
    | { type: "update"; id: string; action: ActionInput }
    | { type: "cancel"; id: string }
    | { type: "get"; id: string }
    | { type: "list"; query?: ActionQuery };

export type MessageResponse<M extends Message> =
    | ErrorResponse
    | (M extends { type: "list" }
          ? ActionList
          : M extends { type: "sign_in" | "current_user" | "update_user" }
            ? User
            : M extends { type: "sign_out" | "test_notification" }
              ? { ok: true }
              : ScheduledAction);
