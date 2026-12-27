import { z } from "zod";
import type { ErrorResponse } from "./error";

export const API_VERSION = "2026-12-27";

export function getId<P extends "sa" | "evt" | "usr" | "ses" | "sl_ses">(
    prefix: P,
): `${P}_${string}` {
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

export interface User {
    id: string;
    object: "user";
    github_login: string;
    notification_topic: string | null;
}

export interface Session {
    id: string;
    object: "session";
    token: string;
    expires_at: number;
    user: User;
}

export interface List<T> {
    object: "list";
    data: T[];
    has_more: boolean;
}

export function validate<T>(
    schema: z.ZodType<T>,
    input: unknown,
): T | ErrorResponse {
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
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
                : `Invalid ${param ?? "request"}.`,
            param,
        },
    };
}

const sessionRequest = z.strictObject({
    code: z.string().regex(/\S/),
    redirect_uri: z.url({ protocol: /^https$/ }),
});
export type SessionRequest = z.infer<typeof sessionRequest>;
export const validateSession = (
    input: unknown,
): SessionRequest | ErrorResponse => validate(sessionRequest, input);

const userRequest = z.strictObject({
    notification_topic: z
        .string()
        .regex(/^[a-zA-Z0-9_-]+$/)
        .nullable(),
});
export type UserRequest = z.infer<typeof userRequest>;
export const validateUser = (input: unknown): UserRequest | ErrorResponse =>
    validate(userRequest, input);
