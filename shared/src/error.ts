export type ErrorCode =
    | "send_at_in_past"
    | "resource_not_found"
    | "permission_denied"
    | "issue_locked"
    | "validation_failed"
    | "body_required"
    | "rate_limited";

export interface ActionError {
    type: "invalid_request_error" | "api_error";
    code: ErrorCode;
    message: string;
    param: string | null;
}

export interface ErrorResponse {
    error: ActionError;
}
