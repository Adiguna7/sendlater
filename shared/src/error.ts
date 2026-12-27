export type ErrorCode =
    | "authentication_required"
    | "action_not_found"
    | "action_not_editable"
    | "send_at_too_far"
    | "github_reauthorization_required"
    | "send_at_in_past"
    | "resource_not_found"
    | "permission_denied"
    | "issue_locked"
    | "validation_failed"
    | "body_required"
    | "rate_limited"
    | "delivery_failed";

export interface ActionError {
    type: "invalid_request_error" | "api_error";
    code: ErrorCode;
    message: string;
    param: string | null;
}

export interface ErrorResponse {
    error: ActionError;
}
