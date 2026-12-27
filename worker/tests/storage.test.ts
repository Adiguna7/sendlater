import { expect, test } from "bun:test";
import type { ActionInput } from "@sendlater/shared";
import { getStorageCipher } from "../src/storage";

function getCipher() {
    return getStorageCipher({
        ENCRYPTION_KEY: btoa(
            String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
        ),
    });
}

test("GitHub token decryption requires the right key and user", async () => {
    const cipher = await getCipher();
    const wrong = await getCipher();
    const tokens = { access_token: "access", refresh_token: "refresh" };
    const data = await cipher.encryptTokens("usr_a", tokens);
    expect(await cipher.decryptTokens("usr_a", data)).toEqual(tokens);
    await expect(wrong.decryptTokens("usr_a", data)).rejects.toThrow();
    await expect(cipher.decryptTokens("usr_b", data)).rejects.toThrow();
});

test("action ciphertext is bound to its owner and action ID", async () => {
    const cipher = await getCipher();
    const wrong = await getCipher();
    const action: ActionInput = {
        type: "github_issue_comment",
        github_issue_comment: {
            repository: "owner/repo",
            issue_number: 2,
            closed_issue_behavior: "skip",
            body: "Private comment",
        },
        send_at: 1798423200,
        metadata: {},
    };
    const data = await cipher.encryptAction("usr_a", "sa_a", action);
    expect(await cipher.decryptAction("usr_a", "sa_a", data)).toEqual(action);
    await expect(wrong.decryptAction("usr_a", "sa_a", data)).rejects.toThrow();
    await expect(cipher.decryptAction("usr_b", "sa_a", data)).rejects.toThrow();
    await expect(cipher.decryptAction("usr_a", "sa_b", data)).rejects.toThrow();
});
