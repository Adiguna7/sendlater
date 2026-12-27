import type {
    ActionInput,
    ActionStatus,
    ErrorCode,
    ErrorResponse,
    ScheduledAction,
    SkipReason,
    User,
} from "@sendlater/shared";
import type { Message, MessageResponse } from "./index";

const main = document.querySelector("main") as HTMLElement;

const statusLabels: Record<ActionStatus, string> = {
    scheduled: "Scheduled",
    processing: "Sending",
    succeeded: "Sent",
    skipped: "Skipped",
    failed: "Failed",
    canceled: "Canceled",
};

const skipReasons: Record<SkipReason, string> = {
    target_closed: "The issue or pull request was closed.",
    pending_review_not_found: "Your pending review was not found.",
    new_commits: "New commits were pushed after your review.",
};

const errorReasons: Partial<Record<ErrorCode, string>> = {
    github_reauthorization_required: "Sign in with GitHub again.",
    resource_not_found: "The issue or pull request was not found.",
    permission_denied: "Your GitHub account cannot post there.",
    issue_locked: "The conversation is locked.",
    body_required: "The comment is empty.",
    rate_limited: "GitHub limited the requests.",
    delivery_failed: "It could not be sent after several tries.",
};

function send<M extends Message>(message: M): Promise<MessageResponse<M>> {
    return browser.runtime.sendMessage(message);
}

function createElement<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    text = "",
): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
}

function createButton(text: string, onClick: () => void): HTMLButtonElement {
    const button = createElement("button", text);
    button.type = "button";
    button.addEventListener("click", (): void => {
        button.disabled = true;
        onClick();
    });
    return button;
}

function getTarget(action: ScheduledAction): string {
    if (action.type === "github_issue_comment") {
        const { repository, issue_number } = action.github_issue_comment;
        return `Comment on ${repository}#${issue_number}`;
    }
    const { repository, pull_number } = action.github_pull_request_review;
    return `Review on ${repository}#${pull_number}`;
}

function getReason(action: ScheduledAction): string | undefined {
    if (action.status === "skipped") return skipReasons[action.skip_reason];
    if (action.status === "failed")
        return (
            errorReasons[action.last_error.code] ?? action.last_error.message
        );
    return undefined;
}

function getBody(action: ScheduledAction): string {
    if (action.type === "github_issue_comment")
        return action.github_issue_comment.body;
    return action.github_pull_request_review.body ?? "";
}

function getInput(
    action: ScheduledAction,
    sendAt: number,
    body: string,
): ActionInput {
    if (action.type === "github_issue_comment")
        return {
            type: action.type,
            github_issue_comment: { ...action.github_issue_comment, body },
            send_at: sendAt,
            metadata: action.metadata,
        };
    return {
        type: action.type,
        github_pull_request_review: {
            ...action.github_pull_request_review,
            body: body.trim() ? body : null,
        },
        send_at: sendAt,
        metadata: action.metadata,
    };
}

function toLocalInput(seconds: number): string {
    const date = new Date(seconds * 1000);
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return date.toISOString().slice(0, 16);
}

function showResult(
    user: User,
    status: HTMLElement,
    result: ScheduledAction | ErrorResponse,
    notice: string,
): void {
    if (!("error" in result)) renderSignedIn(user, notice);
    else if (result.error.code === "authentication_required")
        renderSignedOut(result.error.message);
    else status.textContent = result.error.message;
}

function renderEditor(
    item: HTMLLIElement,
    action: ScheduledAction,
    user: User,
    status: HTMLElement,
): void {
    const sendAt = createElement("input");
    sendAt.type = "datetime-local";
    sendAt.value = toLocalInput(action.send_at);
    sendAt.setAttribute("aria-label", "Send at");
    const body = createElement("textarea");
    body.value = getBody(action);
    body.setAttribute("aria-label", "Text");
    const save = createButton("Save", (): void => {
        const seconds = Math.floor(new Date(sendAt.value).getTime() / 1000);
        void send({
            type: "update",
            id: action.id,
            action: getInput(action, seconds, body.value),
        }).then((result): void => {
            save.disabled = false;
            showResult(user, status, result, "Updated.");
        });
    });
    const back = createButton("Back", (): void => {
        item.replaceWith(renderAction(action, user, status));
    });
    item.replaceChildren(
        createElement("p", getTarget(action)),
        sendAt,
        body,
        save,
        back,
    );
}

function renderAction(
    action: ScheduledAction,
    user: User,
    status: HTMLElement,
): HTMLLIElement {
    const item = createElement("li");
    const time = new Date(action.send_at * 1000).toLocaleString();
    item.append(
        createElement("p", getTarget(action)),
        createElement("p", `${statusLabels[action.status]} · ${time}`),
    );
    const reason = getReason(action);
    if (reason) item.append(createElement("p", reason));
    if (
        action.status === "succeeded" &&
        action.result.url.startsWith("https://github.com/")
    ) {
        const link = createElement("a", "View on GitHub");
        link.href = action.result.url;
        link.target = "_blank";
        item.append(link);
    }
    if (action.status === "scheduled") {
        const cancel = createButton("Cancel", (): void => {
            void send({ type: "cancel", id: action.id }).then(
                (result): void => {
                    cancel.disabled = false;
                    showResult(user, status, result, "Canceled.");
                },
            );
        });
        item.append(
            createButton("Edit", (): void => {
                renderEditor(item, action, user, status);
            }),
            cancel,
        );
    }
    return item;
}

function renderSignedIn(user: User, notice = ""): void {
    const status = createElement("p", notice);
    status.setAttribute("role", "status");
    const list = createElement("ul");
    main.replaceChildren(
        createElement("p", `Signed in as ${user.github_login}`),
        createButton("Sign out", async (): Promise<void> => {
            await send({ type: "sign_out" });
            renderSignedOut();
        }),
        status,
        list,
    );
    void send({ type: "list" }).then((result): void => {
        if ("error" in result) {
            if (result.error.code === "authentication_required")
                renderSignedOut(result.error.message);
            else status.textContent = result.error.message;
            return;
        }
        list.replaceChildren(
            ...(result.data.length
                ? result.data.map(
                      (action): HTMLLIElement =>
                          renderAction(action, user, status),
                  )
                : [createElement("li", "No scheduled actions.")]),
        );
    });
}

function renderSignedOut(message?: string): void {
    const button = createButton(
        "Sign in with GitHub",
        async (): Promise<void> => {
            render(
                await send({ type: "sign_in" }).catch(
                    (): ErrorResponse => ({
                        error: {
                            type: "api_error",
                            code: "validation_failed",
                            message: "Unable to sign in.",
                            param: null,
                        },
                    }),
                ),
            );
        },
    );
    const error = createElement("p", message ?? "");
    error.setAttribute("role", "alert");
    main.replaceChildren(button, error);
}

function render(result: User | ErrorResponse): void {
    if ("error" in result)
        renderSignedOut(
            result.error.code === "authentication_required"
                ? undefined
                : result.error.message,
        );
    else renderSignedIn(result);
}

void send({ type: "current_user" }).then(render);
