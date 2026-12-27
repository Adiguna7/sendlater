import {
    type ActionInput,
    type Cancellation,
    createEvent,
    type ErrorResponse,
    getId,
    validateAction,
    validateActionQuery,
} from "@sendlater/shared";
import { Client, QstashError } from "@upstash/qstash";
import { authenticate, errorResponse, type SessionEnv } from "./sessions";
import type { EditError, UserStore } from "./user-store";

const maxDelaySeconds = 7 * 24 * 60 * 60;

export interface ScheduledActionEnv extends SessionEnv {
    QSTASH_TOKEN: string;
}

interface Route {
    request: Request;
    env: ScheduledActionEnv;
    user: string;
    store: DurableObjectStub<UserStore>;
}

const errors: Record<EditError, [number, string]> = {
    action_not_found: [404, "No scheduled action has this ID."],
    action_not_editable: [409, "The scheduled action can no longer change."],
};

function actionError(code: EditError, param: string | null = null): Response {
    const [status, message] = errors[code];
    return errorResponse(status, code, message, param);
}

async function publish(
    { request, env, user }: Route,
    action: { id: string; send_at: number },
): Promise<string> {
    const origin = new URL(request.url).origin;
    const { messageId } = await new Client({
        token: env.QSTASH_TOKEN,
    }).publishJSON({
        url: `${origin}/v1/deliveries`,
        body: { scheduled_action: action.id, user },
        notBefore: action.send_at,
        failureCallback: `${origin}/v1/deliveries/failed`,
    });
    return messageId;
}

async function cancelMessage(
    env: ScheduledActionEnv,
    messageId: string | null,
): Promise<void> {
    if (!messageId) return;
    await new Client({ token: env.QSTASH_TOKEN }).messages
        .cancel(messageId)
        .catch((error) => {
            if (!(error instanceof QstashError) || error.status !== 404)
                throw error;
        });
}

function logEvent(
    user: string,
    id: string,
    change: Cancellation | { status: "created" | "updated" },
): void {
    console.log(JSON.stringify({ user, event: createEvent(id, change) }));
}

async function readAction(
    request: Request,
): Promise<ActionInput | ErrorResponse> {
    return validateAction(await request.json().catch(() => null), {
        maxDelaySeconds,
    });
}

async function create(route: Route): Promise<Response> {
    const input = await readAction(route.request);
    if ("error" in input) return Response.json(input, { status: 400 });
    const id = getId("sa");
    const messageId = await publish(route, { id, send_at: input.send_at });
    const action = await route.store.createAction(id, input, messageId);
    logEvent(route.user, id, { status: "created" });
    return Response.json(action);
}

async function update(route: Route, id: string): Promise<Response> {
    const input = await readAction(route.request);
    if ("error" in input) return Response.json(input, { status: 400 });
    const current = await route.store.getAction(id);
    if (!current) return actionError("action_not_found");
    const messageId = await publish(route, { id, send_at: input.send_at });
    const updated = await route.store.updateAction(id, input, messageId);
    if (typeof updated === "string") {
        await cancelMessage(route.env, messageId);
        return actionError(updated);
    }
    await cancelMessage(route.env, updated.messageId);
    logEvent(route.user, id, { status: "updated" });
    return Response.json(updated.action);
}

async function cancel(
    { env, user, store }: Route,
    id: string,
): Promise<Response> {
    const canceled = await store.cancelAction(id);
    if (typeof canceled === "string") return actionError(canceled);
    await cancelMessage(env, canceled.messageId);
    const { status, canceled_at, cancellation_reason } = canceled.action;
    logEvent(user, id, { status, canceled_at, cancellation_reason });
    return Response.json(canceled.action);
}

async function get({ store }: Route, id: string): Promise<Response> {
    const stored = await store.getAction(id);
    if (!stored) return actionError("action_not_found");
    return Response.json(stored.action);
}

async function list({ request, store }: Route): Promise<Response> {
    const query = validateActionQuery(
        Object.fromEntries(new URL(request.url).searchParams),
    );
    if ("error" in query) return Response.json(query, { status: 400 });
    const actions = await store.listActions(query);
    if (!actions) return actionError("action_not_found", "starting_after");
    return Response.json(actions);
}

export async function handleScheduledActions(
    request: Request,
    env: ScheduledActionEnv,
): Promise<Response | undefined> {
    const match = /^\/v1\/scheduled_actions(?:\/([^/]+)(\/cancel)?)?$/.exec(
        new URL(request.url).pathname,
    );
    if (!match) return;
    const [, id, canceling] = match;
    const method = request.method;
    const allowed = id
        ? method === "POST" || (method === "GET" && !canceling)
        : method === "POST" || method === "GET";
    if (!allowed) return;
    const session = await authenticate(request, env);
    if (!session)
        return errorResponse(
            401,
            "authentication_required",
            "A valid session is required.",
        );
    if (!(await session.store.takeRequest()))
        return errorResponse(429, "rate_limited", "Too many requests.");
    const route = { request, env, ...session };
    if (!id) return method === "POST" ? create(route) : list(route);
    if (canceling) return cancel(route, id);
    return method === "POST" ? update(route, id) : get(route, id);
}
