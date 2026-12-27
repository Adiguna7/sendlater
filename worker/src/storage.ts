import type { ScheduledAction } from "@sendlater/shared";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ivLength = 12;

export interface GitHubTokens {
    access_token: string;
    refresh_token: string;
    access_expires_at: number;
    refresh_expires_at: number;
}

export async function hash(input: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
    return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
}

export interface StorageCipher {
    encryptTokens(user: string, tokens: GitHubTokens): Promise<ArrayBuffer>;
    decryptTokens(user: string, data: ArrayBuffer): Promise<GitHubTokens>;
    encryptAction(
        user: string,
        id: string,
        action: ScheduledAction,
    ): Promise<ArrayBuffer>;
    decryptAction(
        user: string,
        id: string,
        data: ArrayBuffer,
    ): Promise<ScheduledAction>;
}

export async function getStorageCipher(env: {
    ENCRYPTION_KEY: string;
}): Promise<StorageCipher> {
    const raw = Uint8Array.from(atob(env.ENCRYPTION_KEY), (char) =>
        char.charCodeAt(0),
    );
    if (raw.length !== 32)
        throw new Error("ENCRYPTION_KEY must be 32 bytes encoded as base64.");
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
    ]);

    async function encrypt(
        context: string,
        value: unknown,
    ): Promise<ArrayBuffer> {
        const iv = crypto.getRandomValues(new Uint8Array(ivLength));
        const ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
            key,
            encoder.encode(JSON.stringify(value)),
        );
        const data = new Uint8Array(ivLength + ciphertext.byteLength);
        data.set(iv);
        data.set(new Uint8Array(ciphertext), ivLength);
        return data.buffer;
    }

    async function decrypt<T>(context: string, data: ArrayBuffer): Promise<T> {
        const plaintext = await crypto.subtle.decrypt(
            {
                name: "AES-GCM",
                iv: data.slice(0, ivLength),
                additionalData: encoder.encode(context),
            },
            key,
            data.slice(ivLength),
        );
        return JSON.parse(decoder.decode(plaintext));
    }

    return {
        encryptTokens: (user, tokens) => encrypt(`tokens:${user}`, tokens),
        decryptTokens: (user, data) =>
            decrypt<GitHubTokens>(`tokens:${user}`, data),
        encryptAction: (user, id, action) =>
            encrypt(`action:${user}:${id}`, action),
        decryptAction: (user, id, data) =>
            decrypt<ScheduledAction>(`action:${user}:${id}`, data),
    };
}
