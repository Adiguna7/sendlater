import { DurableObject } from "cloudflare:workers";
import {
    type ActionError,
    type ActionInput,
    type ActionList,
    type ActionOf,
    type ActionQuery,
    API_VERSION,
    type Cancellation,
    getId,
    type Outcome,
    type ScheduledAction,
    type Session,
    type User,
} from "@sendlater/shared";
import { exchangeTokens, type GitHubApp, revokeToken } from "./oauth";
import { type GitHubTokens, getStorageCipher, hash } from "./storage";

const sessionLifetime = 90 * 24 * 60 * 60;
const requestLimit = 60;
const requestWindow = 60;

type ActionSummary = Pick<ScheduledAction, "id" | "created" | "status">;

export type EditError = "action_not_found" | "action_not_editable";

interface StoredState {
    action: ScheduledAction;
    messageId: string | null;
}

interface ClaimedComment {
    action: ActionOf<"github_issue_comment"> & { status: "processing" };
    messageId: string | null;
}

interface StoredAction {
    encrypted: ArrayBuffer;
    messageId: string | null;
}

interface ClaimedPullRequestReview {
    action: ActionOf<"github_pull_request_review"> & { status: "processing" };
    messageId: string | null;
}

type StoredSession = Pick<Session, "id" | "expires_at">;

export function getSessionUser(token: string): string | undefined {
    return /^sl_ses_[A-Za-z0-9]{24}\.(usr_[A-Za-z0-9]{24})$/.exec(token)?.[1];
}

function newScheduledAction(
    input: ActionInput,
    base: Pick<
        ScheduledAction,
        "id" | "object" | "api_version" | "user" | "created"
    >,
): ScheduledAction {
    return {
        ...input,
        ...base,
        status: "scheduled",
        canceled_at: null,
        cancellation_reason: null,
        skip_reason: null,
        last_error: null,
        result: null,
    } as ScheduledAction;
}

export class UserStore extends DurableObject<
    GitHubApp & { ENCRYPTION_KEY: string }
> {
    #cipher = getStorageCipher(this.env);
    #requests = { start: 0, count: 0 };

    get #owner(): string {
        const name = this.ctx.id.name;
        if (!name || !/^usr_[A-Za-z0-9]{24}$/.test(name))
            throw new Error("Expected a user ID as the object name.");
        return name;
    }

    getUser(): Promise<User | undefined> {
        return this.ctx.storage.get<User>("user");
    }

    async putUser(user: User): Promise<void> {
        if (user.id !== this.#owner)
            throw new Error("User does not own this store.");
        const { id, object, github_login, notification_topic } = user;
        await this.ctx.storage.put("user", {
            id,
            object,
            github_login,
            notification_topic,
        });
    }

    async #withCredentials<T>(operation: () => Promise<T>): Promise<T> {
        const result = await this.ctx.blockConcurrencyWhile(async () => {
            try {
                return { value: await operation() };
            } catch (error) {
                return { error };
            }
        });
        if ("error" in result) throw result.error;
        return result.value;
    }

    async createSession(login: string, tokens: GitHubTokens): Promise<Session> {
        return this.#withCredentials(async () => {
            const previous = await this.getUser();
            const user: User = {
                id: this.#owner,
                object: "user",
                github_login: login,
                notification_topic: previous?.notification_topic ?? null,
            };
            const token = `${getId("sl_ses")}.${this.#owner}`;
            const id = getId("ses");
            const expires_at = Math.floor(Date.now() / 1000) + sessionLifetime;
            const cipher = await this.#cipher;
            await this.ctx.storage.put({
                user,
                tokens: await cipher.encryptTokens(this.#owner, tokens),
                [`session:${await hash(token)}`]: { id, expires_at },
            });
            return { id, object: "session", token, expires_at, user };
        });
    }

    async getSession(token: string): Promise<StoredSession | undefined> {
        if (getSessionUser(token) !== this.#owner) return;
        const key = `session:${await hash(token)}`;
        const session = await this.ctx.storage.get<StoredSession>(key);
        if (!session) return;
        const now = Math.floor(Date.now() / 1000);
        if (session.expires_at <= now) {
            await this.ctx.storage.delete(key);
            return;
        }
        session.expires_at = now + sessionLifetime;
        await this.ctx.storage.put(key, session);
        return session;
    }

    async #accessToken(): Promise<string | null> {
        const encrypted = await this.ctx.storage.get<ArrayBuffer>("tokens");
        if (!encrypted) return null;
        const cipher = await this.#cipher;
        const tokens = await cipher.decryptTokens(this.#owner, encrypted);
        const now = Math.floor(Date.now() / 1000);
        if (tokens.access_expires_at > now) return tokens.access_token;
        const next =
            tokens.refresh_expires_at > now
                ? await exchangeTokens(this.env, {
                      grant_type: "refresh_token",
                      refresh_token: tokens.refresh_token,
                  })
                : null;
        if (!next) {
            await this.ctx.storage.delete("tokens");
            return null;
        }
        await this.ctx.storage.put(
            "tokens",
            await cipher.encryptTokens(this.#owner, next),
        );
        return next.access_token;
    }

    async getAccessToken(actionId: string): Promise<string | null> {
        return this.#withCredentials(async () => {
            const token = await this.#accessToken();
            if (!token)
                await this.#failAction(actionId, {
                    type: "api_error",
                    code: "github_reauthorization_required",
                    message: "Sign in with GitHub again to schedule actions.",
                    param: null,
                });
            return token;
        });
    }

    failAction(id: string, lastError: ActionError): Promise<boolean> {
        return this.ctx.blockConcurrencyWhile(() =>
            this.#failAction(id, lastError),
        );
    }

    async #failAction(id: string, lastError: ActionError): Promise<boolean> {
        const stored = await this.getAction(id);
        if (!stored) return false;
        const { action, messageId } = stored;
        if (action.status !== "scheduled" && action.status !== "processing")
            return false;
        const outcome = {
            status: "failed",
            last_error: lastError,
        } satisfies Outcome;
        await this.putAction({ ...action, ...outcome }, messageId);
        return true;
    }

    async signOut(token: string): Promise<boolean> {
        return this.#withCredentials(async () => {
            if (!(await this.getSession(token))) return false;
            const access = await this.#accessToken();
            if (access) await revokeToken(this.env, access);
            await this.ctx.storage.delete([
                "tokens",
                `session:${await hash(token)}`,
            ]);
            return true;
        });
    }

    claimPullRequestReview(
        id: string,
    ): Promise<ClaimedPullRequestReview | undefined> {
        return this.ctx.blockConcurrencyWhile(async () => {
            const stored = await this.getAction(id);
            if (!stored) return undefined;
            const { action, messageId } = stored;
            if (
                action.type !== "github_pull_request_review" ||
                action.status !== "scheduled" ||
                action.send_at > Math.floor(Date.now() / 1000)
            )
                return undefined;
            const processing = { ...action, status: "processing" as const };
            await this.putAction(processing, messageId);
            return { action: processing, messageId };
        });
    }

    async putAction(
        action: ScheduledAction,
        messageId: string | null,
    ): Promise<void> {
        if (action.user !== this.#owner)
            throw new Error("Action belongs to another user.");
        const cipher = await this.#cipher;
        const encrypted = await cipher.encryptAction(
            this.#owner,
            action.id,
            action,
        );
        const { id, created, status } = action;
        await this.ctx.storage.put({
            [`action:${id}`]: { encrypted, messageId } satisfies StoredAction,
            [`summary:${id}`]: { id, created, status } satisfies ActionSummary,
        });
    }

    takeRequest(): boolean {
        const now = Math.floor(Date.now() / 1000);
        if (now - this.#requests.start >= requestWindow)
            this.#requests = { start: now, count: 0 };
        this.#requests.count += 1;
        return this.#requests.count <= requestLimit;
    }

    updateAction(
        id: string,
        input: ActionInput,
        messageId: string,
    ): Promise<StoredState | EditError> {
        return this.ctx.blockConcurrencyWhile(async () => {
            const stored = await this.getAction(id);
            if (!stored) return "action_not_found";
            const { action } = stored;
            if (
                action.status !== "scheduled" ||
                action.send_at <= Math.floor(Date.now() / 1000)
            )
                return "action_not_editable";
            const { object, api_version, user, created } = action;
            const next = newScheduledAction(input, {
                id,
                object,
                api_version,
                user,
                created,
            });
            await this.putAction(next, messageId);
            return { action: next, messageId: stored.messageId };
        });
    }

    async createAction(
        id: string,
        input: ActionInput,
        messageId: string,
    ): Promise<ScheduledAction> {
        const action = newScheduledAction(input, {
            id,
            object: "scheduled_action",
            api_version: API_VERSION,
            user: this.#owner,
            created: Math.floor(Date.now() / 1000),
        });
        await this.putAction(action, messageId);
        return action;
    }

    cancelAction(id: string): Promise<
        | {
              action: ScheduledAction & Cancellation;
              messageId: string | null;
          }
        | EditError
    > {
        return this.ctx.blockConcurrencyWhile(async () => {
            const stored = await this.getAction(id);
            if (!stored) return "action_not_found";
            if (stored.action.status !== "scheduled")
                return "action_not_editable";
            const canceled = {
                ...stored.action,
                status: "canceled",
                canceled_at: Math.floor(Date.now() / 1000),
                cancellation_reason: null,
            } satisfies ScheduledAction;
            await this.putAction(canceled, stored.messageId);
            return { action: canceled, messageId: stored.messageId };
        });
    }

    async getAction(id: string): Promise<StoredState | undefined> {
        const stored = await this.ctx.storage.get<StoredAction>(`action:${id}`);
        if (!stored) return;
        const cipher = await this.#cipher;
        const action = await cipher.decryptAction(
            this.#owner,
            id,
            stored.encrypted,
        );
        return { action, messageId: stored.messageId };
    }

    claimIssueComment(id: string): Promise<ClaimedComment | undefined> {
        return this.ctx.blockConcurrencyWhile(async () => {
            const stored = await this.getAction(id);
            if (!stored) return;
            const { action, messageId } = stored;
            if (
                action.type !== "github_issue_comment" ||
                action.status !== "scheduled" ||
                action.send_at > Math.floor(Date.now() / 1000)
            )
                return;
            const processing = { ...action, status: "processing" as const };
            await this.putAction(processing, messageId);
            return { action: processing, messageId };
        });
    }

    async listActions({
        status,
        limit,
        starting_after,
    }: ActionQuery = {}): Promise<ActionList | undefined> {
        const summaries = await this.ctx.storage.list<ActionSummary>({
            prefix: "summary:",
        });
        const entries = [...summaries.values()].sort(
            (a, b) => b.created - a.created || b.id.localeCompare(a.id),
        );
        const start =
            starting_after === undefined
                ? 0
                : entries.findIndex((entry) => entry.id === starting_after) + 1;
        if (starting_after !== undefined && !start) return;
        const matches = entries
            .slice(start)
            .filter((entry) => !status || entry.status === status);
        const data = await Promise.all(
            matches.slice(0, limit).map(async ({ id }) => {
                const stored = await this.getAction(id);
                if (!stored) throw new Error("Action missing for summary.");
                return stored.action;
            }),
        );
        return { object: "list", data, has_more: data.length < matches.length };
    }
}
