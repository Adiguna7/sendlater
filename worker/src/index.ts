import type { ActionOf, ActionType, Outcome } from "@sendlater/shared";

export type { DeliveryEnv } from "./deliveries";
export * from "./github";
export * from "./issue-comment";
export * from "./pull-request-review";
export * from "./scheduled-actions";
export { authenticate, type SessionEnv } from "./sessions";
export * from "./storage";
export * from "./tokens";
export * from "./user-store";

export interface Handler<T extends ActionType, Context = void> {
    validate(
        action: ActionOf<T>,
    ): Promise<{ status: "ready"; context: Context } | Outcome<T>>;
    handle(action: ActionOf<T>, context: Context): Promise<Outcome<T>>;
}
