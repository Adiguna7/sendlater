import type { D1Database } from "@cloudflare/workers-types";
import { newGitHubError } from "./github";
import type { getStorageCipher } from "./storage";

export interface UserTokenProvider {
    getToken(userId: string): Promise<string>;
}

interface TokenRow {
    github_tokens_encrypted: number[] | null;
    access_expires_at: number | null;
}

export function getUserTokenProvider(
    db: D1Database,
    cipher: Awaited<ReturnType<typeof getStorageCipher>>,
    refresh: (userId: string) => Promise<string>,
): UserTokenProvider {
    return {
        async getToken(userId) {
            const row = await db
                .prepare(
                    "SELECT github_tokens_encrypted, access_expires_at FROM users WHERE id = ?",
                )
                .bind(userId)
                .first<TokenRow>();
            if (!row?.github_tokens_encrypted)
                throw newGitHubError(401, "github_reauthorization_required");
            if (
                row.access_expires_at === null ||
                row.access_expires_at <= Math.floor(Date.now() / 1000)
            )
                return refresh(userId);
            const tokens = await cipher.decryptTokens(
                userId,
                Uint8Array.from(row.github_tokens_encrypted).buffer,
            );
            return tokens.access_token;
        },
    };
}
