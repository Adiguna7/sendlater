import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("sign in two users, rotate once across deliveries, handle revocation and sign out", async () => {
    const state = await mkdtemp(join(tmpdir(), "sendlater-auth-"));
    const server = Bun.spawn(
        [
            "../node_modules/.bin/wrangler",
            "dev",
            "--local",
            "--port",
            "0",
            "--persist-to",
            state,
        ],
        {
            cwd: import.meta.dir,
            env: {
                ...process.env,
                NO_COLOR: "1",
                WRANGLER_SEND_METRICS: "false",
            },
            stdout: "pipe",
            stderr: "inherit",
            timeout: 15000,
        },
    );
    try {
        let output = "";
        for await (const chunk of server.stdout) {
            output += new TextDecoder().decode(chunk);
            const url = output.match(
                /Ready on (http:\/\/(?:localhost|127\.0\.0\.1):\d+)/,
            )?.[1];
            if (!url) continue;
            const response = await fetch(url, {
                headers: { Accept: "application/json" },
            });
            expect(await response.text()).toBe("Session flow passed");
            return;
        }
        throw new Error("Wrangler did not start");
    } finally {
        server.kill();
        await server.exited;
        await rm(state, { recursive: true, force: true });
    }
}, 20000);
