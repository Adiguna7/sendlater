import { DurableObject } from "cloudflare:workers";
import {
    type ActionList,
    type ActionOf,
    type ActionQuery,
    getId,
    type ScheduledAction,
    type Session,
    type User,
} from "@sendlater/shared";
import { type GitHubTokens, getStorageCipher, hash } from "./storage";

type ActionSummary = Pick<ScheduledAction, "id" | "created" | "status">;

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

export class UserStore extends DurableObject<{ ENCRYPTION_KEY: string }> {
    #cipher = getStorageCipher(this.env);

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

    async putTokens(tokens: GitHubTokens): Promise<void> {
        const cipher = await this.#cipher;
        const encrypted = await cipher.encryptTokens(this.#owner, tokens);
        await this.ctx.storage.put("tokens", encrypted);
    }

    async getTokens(): Promise<GitHubTokens | undefined> {
        const encrypted = await this.ctx.storage.get<ArrayBuffer>("tokens");
        if (!encrypted) return;
        return (await this.#cipher).decryptTokens(this.#owner, encrypted);
    }

    deleteTokens(): Promise<boolean> {
        return this.ctx.storage.delete("tokens");
    }

    async createSession(expires_at: number): Promise<Session> {
        const user = await this.getUser();
        if (!user) throw new Error("User not found.");
        const token = `${getId("sl_ses")}.${this.#owner}`;
        const id = getId("ses");
        await this.ctx.storage.put(`session:${await hash(token)}`, {
            id,
            expires_at,
        });
        return { id, object: "session", token, expires_at, user };
    }

    async getSession(token: string): Promise<StoredSession | undefined> {
        if (getSessionUser(token) !== this.#owner) return;
        const key = `session:${await hash(token)}`;
        const session = await this.ctx.storage.get<StoredSession>(key);
        if (session && session.expires_at <= Math.floor(Date.now() / 1000)) {
            await this.ctx.storage.delete(key);
            return;
        }
        return session;
    }

    async deleteSession(token: string): Promise<boolean> {
        return this.ctx.storage.delete(`session:${await hash(token)}`);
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

    async getAction(
        id: string,
    ): Promise<
        { action: ScheduledAction; messageId: string | null } | undefined
    > {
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
    }: ActionQuery = {}): Promise<ActionList> {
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
        if (starting_after !== undefined && !start)
            throw new Error("Invalid starting_after.");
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
