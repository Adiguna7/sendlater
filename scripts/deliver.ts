import { SignJWT } from "jose";

export async function signDelivery(
    body: string,
    url: string,
    key: string,
): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(body),
    );
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ body: Buffer.from(digest).toString("base64url") })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer("Upstash")
        .setSubject(url)
        .setIssuedAt(now)
        .setNotBefore(now)
        .setExpirationTime(now + 300)
        .setJti(crypto.randomUUID())
        .sign(new TextEncoder().encode(key));
}

if (import.meta.main) {
    const [user, scheduledAction, url = "http://localhost:8787/v1/deliveries"] =
        Bun.argv.slice(2);
    const key = process.env.QSTASH_CURRENT_SIGNING_KEY;
    if (!user || !scheduledAction || !key) {
        console.error(
            "Usage: bun --env-file=worker/.dev.vars scripts/deliver.ts <user> <scheduled_action> [url]",
        );
        process.exit(1);
    }
    const body = JSON.stringify({ scheduled_action: scheduledAction, user });
    const response = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Upstash-Signature": await signDelivery(body, url, key),
        },
        body,
    });
    console.log(response.status);
}
