import type { ActionOf } from "@sendlater/shared";
import { deliverIssueComment, GitHubError, type UserStore } from "../../src";

export { UserStore } from "../../src";

export default {
    async fetch(request, { USERS }): Promise<Response> {
        const action = await request.json<ActionOf<"github_issue_comment">>();
        const store = USERS.getByName(action.user);
        if (request.method === "PUT") {
            await store.putAction(action, "message-id");
            return new Response(null, { status: 204 });
        }
        const outcome = await deliverIssueComment(
            USERS,
            {
                async getToken(user): Promise<string> {
                    return `token-${user}`;
                },
            },
            { user: action.user, scheduled_action: action.id },
        ).catch((error: Error) => {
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
