import type { ScheduledAction } from "@sendlater/shared";
import type { DeliveryEnv } from "../../src";
import worker, { UserStore } from "../../src/worker";

export { UserStore };

export default {
    async fetch(request, env): Promise<Response> {
        if (request.method === "PUT") {
            const action = await request.json<ScheduledAction>();
            const store = env.USERS.getByName(action.user);
            await store.createSession("octocat", {
                access_token: `token-${action.user}`,
                refresh_token: "refresh",
                access_expires_at: 4102444800,
                refresh_expires_at: 4102444800,
            });
            await store.putAction(action, "message-id");
            return new Response(null, { status: 204 });
        }
        if (request.method === "GET") {
            const url = new URL(request.url);
            const stored = await env.USERS.getByName(
                url.searchParams.get("user") ?? "",
            ).getAction(url.searchParams.get("id") ?? "");
            return Response.json(stored?.action);
        }
        return worker.fetch(request, env);
    },
} satisfies ExportedHandler<DeliveryEnv>;
