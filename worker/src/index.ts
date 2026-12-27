import type { ActionOf, ActionType, Outcome } from "@sendlater/shared";

export * from "./github";
export { authenticate, type SessionEnv } from "./sessions";
export * from "./storage";
export * from "./tokens";
export * from "./user-store";

export interface Handler<T extends ActionType, Context = void> {
    check(
        action: ActionOf<T>,
    ): Promise<{ status: "ready"; context: Context } | Outcome<T>>;
    act(action: ActionOf<T>, context: Context): Promise<Outcome<T>>;
}
