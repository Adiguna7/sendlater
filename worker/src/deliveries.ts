import {
    type ActionError,
    createEvent,
    type Delivery,
    type ErrorResponse,
    type Outcome,
    validateDelivery,
} from "@sendlater/shared";
import { Receiver } from "@upstash/qstash";
import { handleIssueComment } from "./issue-comment";
import { handlePullRequestReview } from "./pull-request-review";
import type { SessionEnv } from "./sessions";
import { newUserTokenProvider, type TokenProvider } from "./tokens";
import type { UserStore } from "./user-store";

export interface DeliveryEnv extends SessionEnv {
    QSTASH_CURRENT_SIGNING_KEY: string;
    QSTASH_NEXT_SIGNING_KEY: string;
}

const deliveryFailed: ActionError = {
    type: "api_error",
    code: "delivery_failed",
    message: "The action could not be delivered after all retries.",
    param: null,
};

async function getSignedBody(
    request: Request,
    env: DeliveryEnv,
): Promise<string | undefined> {
    const signature = request.headers.get("Upstash-Signature");
    const body = await request.text();
    if (!signature) return;
    const receiver = new Receiver({
        currentSigningKey: env.QSTASH_CURRENT_SIGNING_KEY,
        nextSigningKey: env.QSTASH_NEXT_SIGNING_KEY,
    });
    const valid = await receiver
        .verify({ signature, body, url: request.url })
        .catch(() => false);
    if (valid) return body;
}

function unauthorized(): Response {
    const body: ErrorResponse = {
        error: {
            type: "invalid_request_error",
            code: "authentication_required",
            message: "A valid QStash signature is required.",
            param: null,
        },
    };
    return Response.json(body, { status: 401 });
}

function parseDelivery(body: string): unknown {
    try {
        return JSON.parse(body);
    } catch {
        return null;
    }
}

function parseFailureCallback(body: string): unknown {
    try {
        const { sourceBody } = JSON.parse(body) as { sourceBody: string };
        return JSON.parse(atob(sourceBody));
    } catch {
        return null;
    }
}

function logOutcome(delivery: Delivery, outcome: Outcome): void {
    console.log(
        JSON.stringify({
            user: delivery.user,
            event: createEvent(delivery.scheduled_action, outcome),
        }),
    );
}

async function handleAction(
    store: DurableObjectStub<UserStore>,
    tokens: TokenProvider,
    id: string,
): Promise<Outcome | undefined> {
    const stored = await store.getAction(id);
    switch (stored?.action.type) {
        case "github_issue_comment":
            return handleIssueComment(store, tokens, id);
        case "github_pull_request_review":
            return handlePullRequestReview(store, tokens, id);
        default:
            return undefined;
    }
}

export async function handleDelivery(
    request: Request,
    env: DeliveryEnv,
): Promise<Response> {
    const body = await getSignedBody(request, env);
    if (body === undefined) return unauthorized();
    const delivery = validateDelivery(parseDelivery(body));
    if ("error" in delivery) return Response.json(delivery, { status: 400 });
    const id = delivery.scheduled_action;
    try {
        const outcome = await handleAction(
            env.USERS.getByName(delivery.user),
            newUserTokenProvider(env.USERS, id),
            id,
        );
        if (outcome) logOutcome(delivery, outcome);
        return new Response(null, { status: 200 });
    } catch {
        return new Response(null, { status: 500 });
    }
}

export async function handleFailDelivery(
    request: Request,
    env: DeliveryEnv,
): Promise<Response> {
    const body = await getSignedBody(request, env);
    if (body === undefined) return unauthorized();
    const delivery = validateDelivery(parseFailureCallback(body));
    if ("error" in delivery) return Response.json(delivery, { status: 400 });
    const store = env.USERS.getByName(delivery.user);
    if (await store.failAction(delivery.scheduled_action, deliveryFailed))
        logOutcome(delivery, { status: "failed", last_error: deliveryFailed });
    return new Response(null, { status: 200 });
}
