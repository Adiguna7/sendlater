import { newGitHubError } from "./github";
import type { UserStore } from "./user-store";

export interface UserTokenProvider {
    getToken(userId: string): Promise<string>;
}

export function getUserTokenProvider(
    users: DurableObjectNamespace<UserStore>,
    refresh: (userId: string) => Promise<string>,
): UserTokenProvider {
    return {
        async getToken(userId) {
            const tokens = await users.getByName(userId).getTokens();
            if (!tokens)
                throw newGitHubError(401, "github_reauthorization_required");
            if (tokens.access_expires_at <= Math.floor(Date.now() / 1000))
                return refresh(userId);
            return tokens.access_token;
        },
    };
}
