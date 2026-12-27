import type { ActionOf } from "@sendlater/shared";
import {
    GitHubError,
    handlePullRequestReview,
    type UserStore,
} from "../../src";

export { UserStore } from "../../src";

export default {
    async fetch(request, { USERS }): Promise<Response> {
        const action =
            await request.json<ActionOf<"github_pull_request_review">>();
        const store = USERS.getByName(action.user);
        if (request.method === "PUT") {
            if (!new URL(request.url).searchParams.has("without_user"))
                await store.putUser({
                    id: action.user,
                    object: "user",
                    github_login: "octocat",
                    notification_topic: null,
                });
            await store.putAction(action, "msg_1");
            return new Response(null, { status: 204 });
        }
        const outcome = await handlePullRequestReview(
            store,
            {
                async getToken(userId: string): Promise<string> {
                    return `token-${userId}`;
                },
            },
            action.id,
        ).catch((error: Error): "retry" => {
            if (!(error instanceof GitHubError) || !error.retryable)
                throw error;
            return "retry";
        });
        return Response.json({
            outcome,
            stored: await store.getAction(action.id),
        });
    },
} satisfies ExportedHandler<{ USERS: DurableObjectNamespace<UserStore> }>;
