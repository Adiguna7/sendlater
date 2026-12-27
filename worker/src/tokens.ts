import { GitHubError, newGitHubError } from "./github";
import type { UserStore } from "./user-store";

export interface TokenProvider {
    getToken(userId: string): Promise<string>;
}

export function newUserTokenProvider(
    users: DurableObjectNamespace<UserStore>,
    actionId: string,
): TokenProvider {
    return {
        async getToken(userId): Promise<string> {
            const token = await users
                .getByName(userId)
                .getAccessToken(actionId)
                .catch(() => {
                    throw new GitHubError(null, true, 502);
                });
            if (!token)
                throw newGitHubError(401, "github_reauthorization_required");
            return token;
        },
    };
}
