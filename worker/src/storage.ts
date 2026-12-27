import type { ActionInput } from "@sendlater/shared";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ivLength = 12;

export interface GitHubTokens {
    access_token: string;
    refresh_token: string;
}

export async function hashSessionToken(token: string) {
    return crypto.subtle.digest("SHA-256", encoder.encode(token));
}

export async function getStorageCipher(env: { ENCRYPTION_KEY: string }) {
    const raw = Uint8Array.from(atob(env.ENCRYPTION_KEY), (char) =>
        char.charCodeAt(0),
    );
    if (raw.length !== 32)
        throw new Error("ENCRYPTION_KEY must be 32 bytes encoded as base64.");
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
    ]);

    async function encrypt(context: string, value: unknown) {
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
        encryptTokens: (user: string, tokens: GitHubTokens) =>
            encrypt(`tokens:${user}`, tokens),
        decryptTokens: (user: string, data: ArrayBuffer) =>
            decrypt<GitHubTokens>(`tokens:${user}`, data),
        encryptAction: (user: string, id: string, action: ActionInput) =>
            encrypt(`action:${user}:${id}`, action),
        decryptAction: (user: string, id: string, data: ArrayBuffer) =>
            decrypt<ActionInput>(`action:${user}:${id}`, data),
    };
}
