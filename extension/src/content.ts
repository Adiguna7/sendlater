import {
    type ActionInput,
    type ScheduledAction,
    type User,
    validateAction,
} from "@sendlater/shared";
import type { Message, MessageResponse } from "./index";

export type SendMessage = <M extends Message>(
    message: M,
) => Promise<MessageResponse<M>>;

export interface ContentOptions {
    document?: Document;
    location?: Pick<Location, "pathname">;
    sendMessage?: SendMessage;
    now?: () => Date;
}

export interface MountedContent {
    sync(): void;
    destroy(): void;
}

type TargetKind = "comment" | "review";
type ReviewEvent = "comment" | "approve" | "request_changes";
type Behavior = "send" | "skip";
type Preset = "tomorrow" | "next_working_day" | "custom";

interface PageRoute {
    repository: string;
    number: number;
    allowComment: boolean;
    allowReview: boolean;
}

interface MountTarget {
    kind: TargetKind;
    container: Element;
    button: HTMLButtonElement;
    textarea: HTMLTextAreaElement;
}

interface BrowserGlobal {
    browser?: {
        runtime?: {
            sendMessage?: SendMessage;
        };
    };
}

const REPO_PATTERN = "[a-zA-Z0-9][a-zA-Z0-9-]*\\/(?!\\.{1,2}$)[a-zA-Z0-9._-]+";
const ISSUE_ROUTE = new RegExp(`^\\/(${REPO_PATTERN})\\/issues\\/(\\d+)\\/?$`);
const PULL_CONVERSATION_ROUTE = new RegExp(
    `^\\/(${REPO_PATTERN})\\/pull\\/(\\d+)\\/?$`,
);
const PULL_SUBROUTE = new RegExp(
    `^\\/(${REPO_PATTERN})\\/pull\\/(\\d+)\\/(?:files|changes|commits)(?:\\/.*)?$`,
);

function normalizeText(text: string | null | undefined): string {
    return (text ?? "").replace(/\s+/g, " ").trim();
}

function parseRoute(pathname: string): PageRoute | null {
    const issueMatch = ISSUE_ROUTE.exec(pathname);
    if (issueMatch?.[1] && issueMatch[2]) {
        return {
            repository: issueMatch[1],
            number: Number(issueMatch[2]),
            allowComment: true,
            allowReview: false,
        };
    }
    const pullMatch = PULL_CONVERSATION_ROUTE.exec(pathname);
    if (pullMatch?.[1] && pullMatch[2]) {
        return {
            repository: pullMatch[1],
            number: Number(pullMatch[2]),
            allowComment: true,
            allowReview: true,
        };
    }
    const subMatch = PULL_SUBROUTE.exec(pathname);
    if (subMatch?.[1] && subMatch[2]) {
        return {
            repository: subMatch[1],
            number: Number(subMatch[2]),
            allowComment: false,
            allowReview: true,
        };
    }
    return null;
}

function findButtonByLabel(
    root: ParentNode,
    label: string,
): HTMLButtonElement | null {
    const buttons = root.querySelectorAll("button");
    for (const candidate of buttons) {
        if (candidate.hasAttribute("data-sendlater-schedule")) continue;
        if (normalizeText(candidate.textContent) === label) {
            return candidate as HTMLButtonElement;
        }
    }
    return null;
}

function findCommentTarget(doc: Document): MountTarget | null {
    const reactComposers = doc.querySelectorAll(
        "[data-testid='comment-composer']",
    );
    for (const composer of reactComposers) {
        if (
            composer.closest(
                "[data-testid^='comment-viewer-outer-box-'], .js-comment, .review-thread-reply, .js-inline-comment-form, .inline-comment-form-container",
            )
        ) {
            continue;
        }
        const textarea = composer.querySelector("textarea");
        const button = findButtonByLabel(composer, "Comment");
        if (textarea && button) {
            return {
                kind: "comment",
                container: composer,
                button,
                textarea: textarea as HTMLTextAreaElement,
            };
        }
    }

    const classicForms = doc.querySelectorAll("form.js-new-comment-form");
    for (const form of classicForms) {
        if (
            form.classList.contains("js-inline-comment-form") ||
            form.closest(
                ".review-thread-reply, .js-line-comments, .inline-comment-form-container, .js-comment-update",
            )
        ) {
            continue;
        }
        const textarea = form.querySelector(
            "textarea#new_comment_field, textarea[name='comment[body]'], textarea",
        );
        const button = findButtonByLabel(form, "Comment");
        if (textarea && button) {
            return {
                kind: "comment",
                container: form,
                button,
                textarea: textarea as HTMLTextAreaElement,
            };
        }
    }

    return null;
}

function findReviewTarget(doc: Document): MountTarget | null {
    const buttons = doc.querySelectorAll("button");
    for (const candidate of buttons) {
        if (candidate.hasAttribute("data-sendlater-schedule")) continue;
        if (normalizeText(candidate.textContent) !== "Submit review") continue;
        const container = candidate.closest(
            "details.js-reviews-container, [role='dialog'], dialog, #submit-review, form[action$='/reviews'], form",
        );
        if (!container) continue;
        const textarea = container.querySelector(
            "#pull_request_review_body, textarea[name='pull_request_review[body]'], textarea",
        );
        if (!textarea) continue;
        return {
            kind: "review",
            container,
            button: candidate as HTMLButtonElement,
            textarea: textarea as HTMLTextAreaElement,
        };
    }
    return null;
}

function readPageSummary(doc: Document): string {
    const selectors = [
        "[data-testid='issue-title']",
        ".js-issue-title",
        "h1 [data-component='Text']",
        "h1 [class*='markdownTitle']",
        "h1 [class*='markdown-title']",
    ];
    for (const selector of selectors) {
        const element = doc.querySelector(selector);
        const text = normalizeText(element?.textContent);
        if (text) return text;
    }
    const heading = doc.querySelector("h1");
    const fallback = normalizeText(heading?.textContent).replace(
        /\s*(?:-\s*)?#\d+\s*$/,
        "",
    );
    return fallback;
}

function mapReviewValue(raw: string): ReviewEvent | null {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "approve") return "approve";
    if (
        normalized === "reject" ||
        normalized === "request_changes" ||
        normalized === "request-changes"
    ) {
        return "request_changes";
    }
    if (normalized === "comment") return "comment";
    return null;
}

function mapReviewLabel(raw: string): ReviewEvent | null {
    const normalized = normalizeText(raw).toLowerCase();
    if (normalized.includes("request changes")) return "request_changes";
    if (normalized.includes("approve")) return "approve";
    if (normalized.includes("comment")) return "comment";
    return null;
}

function readReviewEvent(container: Element): ReviewEvent {
    const checked = container.querySelector(
        "input[type='radio']:checked",
    ) as HTMLInputElement | null;
    if (checked) {
        const byValue = mapReviewValue(checked.value);
        if (byValue) return byValue;
        const aria = checked.getAttribute("aria-label") ?? "";
        const byAria = mapReviewLabel(aria);
        if (byAria) return byAria;
        const wrappedLabel = checked.closest("label")?.textContent ?? "";
        const byWrapped = mapReviewLabel(wrappedLabel);
        if (byWrapped) return byWrapped;
        if (checked.id) {
            const escapedId = checked.id.replace(/"/g, '\\"');
            const linked =
                container.querySelector(`label[for="${escapedId}"]`)
                    ?.textContent ?? "";
            const byLinked = mapReviewLabel(linked);
            if (byLinked) return byLinked;
        }
    }
    const ariaRadio = container.querySelector(
        "[role='radio'][aria-checked='true']",
    );
    if (ariaRadio) {
        const byRole = mapReviewLabel(
            ariaRadio.getAttribute("aria-label") ?? ariaRadio.textContent ?? "",
        );
        if (byRole) return byRole;
    }
    return "comment";
}

function tomorrowAtNine(base: Date): Date {
    return new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate() + 1,
        9,
        0,
        0,
        0,
    );
}

function nextWorkingDayAtNine(base: Date): Date {
    const date = tomorrowAtNine(base);
    while (date.getDay() === 0 || date.getDay() === 6) {
        date.setDate(date.getDate() + 1);
    }
    return date;
}

function padTwoDigits(value: number): string {
    return String(value).padStart(2, "0");
}

function formatLocalDateTime(date: Date): string {
    const year = date.getFullYear();
    const month = padTwoDigits(date.getMonth() + 1);
    const day = padTwoDigits(date.getDate());
    const hours = padTwoDigits(date.getHours());
    const minutes = padTwoDigits(date.getMinutes());
    return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function parseLocalDateTime(value: string): number | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
        value.trim(),
    );
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hours = Number(match[4]);
    const minutes = Number(match[5]);
    const seconds = match[6] ? Number(match[6]) : 0;
    const date = new Date(year, month - 1, day, hours, minutes, seconds, 0);
    if (
        Number.isNaN(date.getTime()) ||
        date.getFullYear() !== year ||
        date.getMonth() !== month - 1 ||
        date.getDate() !== day
    ) {
        return null;
    }
    return Math.floor(date.getTime() / 1000);
}

function computePresetTimestamp(
    preset: Preset,
    customValue: string,
    base: Date,
): number | null {
    if (preset === "tomorrow") {
        return Math.floor(tomorrowAtNine(base).getTime() / 1000);
    }
    if (preset === "next_working_day") {
        return Math.floor(nextWorkingDayAtNine(base).getTime() / 1000);
    }
    return parseLocalDateTime(customValue);
}

function clearCommentBox(doc: Document, textarea: HTMLTextAreaElement): void {
    const view = doc.defaultView as (Window & typeof globalThis) | null;
    const proto = view?.HTMLTextAreaElement?.prototype;
    const setter = proto
        ? Object.getOwnPropertyDescriptor(proto, "value")?.set
        : undefined;
    if (setter) {
        setter.call(textarea, "");
    } else {
        textarea.value = "";
    }
    const EventCtor = view?.Event ?? Event;
    textarea.dispatchEvent(new EventCtor("input", { bubbles: true }));
    textarea.dispatchEvent(new EventCtor("change", { bubbles: true }));
}

function closeReviewDialog(doc: Document, button: HTMLButtonElement): void {
    const details = button.closest("details") as HTMLDetailsElement | null;
    if (details) {
        details.open = false;
        details.removeAttribute("open");
        return;
    }
    const dialog = button.closest("dialog") as HTMLDialogElement | null;
    if (dialog) {
        if (typeof dialog.close === "function") {
            dialog.close();
        }
        dialog.removeAttribute("open");
        return;
    }
    const roleDialog = button.closest("[role='dialog']");
    if (roleDialog) {
        const closeButton = roleDialog.querySelector(
            "button[aria-label='Close'], button[aria-label='Close dialog'], [data-close-dialog]",
        ) as HTMLElement | null;
        if (closeButton) {
            closeButton.click();
            return;
        }
        const view = doc.defaultView as (Window & typeof globalThis) | null;
        const KeyEvent = view?.KeyboardEvent ?? KeyboardEvent;
        roleDialog.dispatchEvent(
            new KeyEvent("keydown", {
                key: "Escape",
                bubbles: true,
                cancelable: true,
            }),
        );
    }
}

function buildActionInput(
    doc: Document,
    route: PageRoute,
    target: MountTarget,
    sendAt: number,
    behavior: Behavior,
): ActionInput {
    const summary = readPageSummary(doc);
    const metadata: Record<string, string> = summary ? { summary } : {};
    if (target.kind === "comment") {
        return {
            type: "github_issue_comment",
            github_issue_comment: {
                repository: route.repository,
                issue_number: route.number,
                body: target.textarea.value,
                closed_issue_behavior: behavior,
            },
            send_at: sendAt,
            metadata,
        };
    }
    const rawBody = target.textarea.value;
    return {
        type: "github_pull_request_review",
        github_pull_request_review: {
            repository: route.repository,
            pull_number: route.number,
            event: readReviewEvent(target.container),
            body: /\S/.test(rawBody) ? rawBody : null,
            new_commits_behavior: behavior,
        },
        send_at: sendAt,
        metadata,
    };
}

function getRuntimeSender(): SendMessage | undefined {
    return (globalThis as BrowserGlobal).browser?.runtime?.sendMessage;
}

async function fetchCurrentUser(
    sendMessage: SendMessage | undefined,
): Promise<User | null> {
    if (!sendMessage) return null;
    try {
        const response = await sendMessage({ type: "current_user" });
        if (!response || "error" in response) return null;
        return response;
    } catch {
        return null;
    }
}

function createOverlayShell(
    doc: Document,
    onClose: () => void,
): { overlay: HTMLDivElement; panel: HTMLDivElement } {
    const overlay = doc.createElement("div");
    overlay.setAttribute("data-sendlater-overlay", "true");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Schedule with sendlater");
    overlay.setAttribute(
        "style",
        "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.4);",
    );

    const panel = doc.createElement("div");
    panel.setAttribute("data-sendlater-panel", "true");
    panel.setAttribute(
        "style",
        "min-width:320px;max-width:420px;padding:16px;border-radius:8px;background:#ffffff;color:#1f2328;box-shadow:0 8px 24px rgba(0,0,0,0.2);font-family:system-ui,sans-serif;font-size:14px;",
    );

    overlay.addEventListener("click", (event: Event): void => {
        if (event.target === overlay) onClose();
    });

    overlay.appendChild(panel);
    return { overlay, panel };
}

function createErrorBanner(doc: Document): HTMLParagraphElement {
    const error = doc.createElement("p");
    error.setAttribute("data-sendlater-error", "true");
    error.setAttribute("role", "alert");
    error.hidden = true;
    error.setAttribute("style", "margin:8px 0 0;color:#d1242f;font-size:13px;");
    return error;
}

function showError(banner: HTMLParagraphElement, message: string): void {
    banner.textContent = message;
    banner.hidden = false;
}

function renderSignedOutPanel(
    doc: Document,
    panel: HTMLDivElement,
    sendMessage: SendMessage | undefined,
    onSignedIn: () => void,
    onClose: () => void,
): void {
    panel.replaceChildren();

    const errorBanner = createErrorBanner(doc);

    const actions = doc.createElement("div");
    actions.setAttribute(
        "style",
        "display:flex;gap:8px;justify-content:flex-end;align-items:center;",
    );

    const cancelButton = doc.createElement("button");
    cancelButton.type = "button";
    cancelButton.setAttribute("data-sendlater-action", "cancel");
    cancelButton.textContent = "Cancel";
    cancelButton.addEventListener("click", (): void => {
        onClose();
    });

    const signInButton = doc.createElement("button");
    signInButton.type = "button";
    signInButton.setAttribute("data-sendlater-action", "sign-in");
    signInButton.textContent = "Sign in with GitHub";
    signInButton.addEventListener("click", (): void => {
        if (!sendMessage) {
            showError(errorBanner, "Extension runtime is unavailable.");
            return;
        }
        signInButton.disabled = true;
        void sendMessage({ type: "sign_in" })
            .then((result): void => {
                if (!panel.isConnected) return;
                if (!result || "error" in result) {
                    signInButton.disabled = false;
                    showError(
                        errorBanner,
                        result?.error.message ?? "Unable to sign in.",
                    );
                    return;
                }
                onSignedIn();
            })
            .catch((): void => {
                if (!panel.isConnected) return;
                signInButton.disabled = false;
                showError(errorBanner, "Unable to sign in.");
            });
    });

    actions.appendChild(cancelButton);
    actions.appendChild(signInButton);
    panel.appendChild(actions);
    panel.appendChild(errorBanner);
}

function renderSignedInPanel(
    doc: Document,
    panel: HTMLDivElement,
    route: PageRoute,
    target: MountTarget,
    sendMessage: SendMessage | undefined,
    now: () => Date,
    onClose: () => void,
): void {
    panel.replaceChildren();

    const form = doc.createElement("form");
    form.setAttribute("data-sendlater-form", "true");

    const presetGroup = doc.createElement("fieldset");
    presetGroup.setAttribute(
        "style",
        "border:0;margin:0 0 12px;padding:0;display:flex;flex-direction:column;gap:6px;",
    );

    const presets: Array<{ value: Preset; label: string }> = [
        { value: "tomorrow", label: "Tomorrow 09:00" },
        { value: "next_working_day", label: "Next working day 09:00" },
        { value: "custom", label: "Custom" },
    ];

    const customInput = doc.createElement("input");
    customInput.type = "datetime-local";
    customInput.name = "custom_send_at";
    customInput.value = formatLocalDateTime(tomorrowAtNine(now()));
    customInput.hidden = true;
    customInput.setAttribute("style", "margin-top:4px;padding:4px 6px;");

    for (const option of presets) {
        const label = doc.createElement("label");
        label.setAttribute(
            "style",
            "display:flex;align-items:center;gap:6px;cursor:pointer;",
        );
        const radio = doc.createElement("input");
        radio.type = "radio";
        radio.name = "preset";
        radio.value = option.value;
        radio.checked = option.value === "tomorrow";
        radio.addEventListener("change", (): void => {
            customInput.hidden = !(radio.checked && option.value === "custom");
        });
        label.appendChild(radio);
        label.appendChild(doc.createTextNode(option.label));
        presetGroup.appendChild(label);
    }
    presetGroup.appendChild(customInput);

    const behaviorFieldName =
        target.kind === "comment"
            ? "closed_issue_behavior"
            : "new_commits_behavior";
    const behaviorLabelText =
        target.kind === "comment"
            ? "When issue is closed"
            : "When PR has new commits";

    const behaviorWrapper = doc.createElement("label");
    behaviorWrapper.setAttribute(
        "style",
        "display:flex;flex-direction:column;gap:4px;margin-bottom:12px;",
    );
    behaviorWrapper.appendChild(doc.createTextNode(behaviorLabelText));

    const behaviorSelect = doc.createElement("select");
    behaviorSelect.name = behaviorFieldName;
    behaviorSelect.setAttribute("style", "padding:4px 6px;");

    const skipOption = doc.createElement("option");
    skipOption.value = "skip";
    skipOption.textContent = "Skip";
    skipOption.selected = true;

    const sendOption = doc.createElement("option");
    sendOption.value = "send";
    sendOption.textContent = "Send";

    behaviorSelect.appendChild(skipOption);
    behaviorSelect.appendChild(sendOption);
    behaviorWrapper.appendChild(behaviorSelect);

    const errorBanner = createErrorBanner(doc);

    const footer = doc.createElement("div");
    footer.setAttribute(
        "style",
        "display:flex;gap:8px;justify-content:flex-end;margin-top:12px;",
    );

    const cancelButton = doc.createElement("button");
    cancelButton.type = "button";
    cancelButton.setAttribute("data-sendlater-action", "cancel");
    cancelButton.textContent = "Cancel";
    cancelButton.addEventListener("click", (): void => {
        onClose();
    });

    const submitButton = doc.createElement("button");
    submitButton.type = "submit";
    submitButton.setAttribute("data-sendlater-action", "submit");
    submitButton.textContent = "Schedule";

    footer.appendChild(cancelButton);
    footer.appendChild(submitButton);

    form.appendChild(presetGroup);
    form.appendChild(behaviorWrapper);
    form.appendChild(errorBanner);
    form.appendChild(footer);

    form.addEventListener("submit", (event: Event): void => {
        event.preventDefault();
        errorBanner.hidden = true;
        if (!sendMessage) {
            showError(errorBanner, "Extension runtime is unavailable.");
            return;
        }
        const checkedPreset = form.querySelector(
            "input[name='preset']:checked",
        ) as HTMLInputElement | null;
        const preset = (checkedPreset?.value ?? "tomorrow") as Preset;
        const currentTime = now();
        const sendAt = computePresetTimestamp(
            preset,
            customInput.value,
            currentTime,
        );
        if (sendAt === null) {
            showError(errorBanner, "Enter a valid custom date and time.");
            return;
        }
        const behavior: Behavior =
            behaviorSelect.value === "send" ? "send" : "skip";
        const candidate = buildActionInput(
            doc,
            route,
            target,
            sendAt,
            behavior,
        );
        const validated = validateAction(candidate, {
            now: Math.floor(currentTime.getTime() / 1000),
        });
        if ("error" in validated) {
            showError(errorBanner, validated.error.message);
            return;
        }
        submitButton.disabled = true;
        void sendMessage({ type: "schedule", action: validated })
            .then(
                (
                    response: MessageResponse<{
                        type: "schedule";
                        action: ActionInput;
                    }>,
                ): void => {
                    if (!panel.isConnected) return;
                    if (!response || "error" in response) {
                        submitButton.disabled = false;
                        showError(
                            errorBanner,
                            response?.error.message ??
                                "Unable to schedule action.",
                        );
                        return;
                    }
                    const scheduled: ScheduledAction = response;
                    if (scheduled.type === "github_issue_comment") {
                        clearCommentBox(doc, target.textarea);
                    } else {
                        closeReviewDialog(doc, target.button);
                    }
                    onClose();
                },
            )
            .catch((): void => {
                if (!panel.isConnected) return;
                submitButton.disabled = false;
                showError(errorBanner, "Unable to schedule action.");
            });
    });

    panel.appendChild(form);
}

function openScheduleOverlay(
    doc: Document,
    route: PageRoute,
    target: MountTarget,
    sendMessage: SendMessage | undefined,
    now: () => Date,
): void {
    const existing = doc.querySelectorAll("[data-sendlater-overlay]");
    for (const node of existing) {
        node.remove();
    }

    let closed = false;
    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === "Escape") close();
    };
    const close = (): void => {
        if (closed) return;
        closed = true;
        doc.removeEventListener("keydown", onKeyDown);
        shell.overlay.remove();
    };

    const shell = createOverlayShell(doc, close);
    doc.addEventListener("keydown", onKeyDown);
    doc.body.appendChild(shell.overlay);

    const showSignedIn = (): void => {
        renderSignedInPanel(
            doc,
            shell.panel,
            route,
            target,
            sendMessage,
            now,
            close,
        );
    };

    void fetchCurrentUser(sendMessage).then((user): void => {
        if (!shell.overlay.isConnected) return;
        if (user) {
            showSignedIn();
        } else {
            renderSignedOutPanel(
                doc,
                shell.panel,
                sendMessage,
                showSignedIn,
                close,
            );
        }
    });
}

function ensureScheduleButton(
    doc: Document,
    route: PageRoute,
    target: MountTarget,
    sendMessage: SendMessage | undefined,
    now: () => Date,
): void {
    const adjacent = target.button.previousElementSibling;
    if (adjacent?.getAttribute("data-sendlater-schedule") === target.kind) {
        return;
    }

    const staleButtons = target.container.querySelectorAll(
        `[data-sendlater-schedule="${target.kind}"]`,
    );
    for (const stale of staleButtons) {
        stale.remove();
    }

    const scheduleButton = doc.createElement("button");
    scheduleButton.type = "button";
    scheduleButton.setAttribute("data-sendlater-schedule", target.kind);
    scheduleButton.textContent = "Schedule";
    scheduleButton.setAttribute(
        "style",
        "margin-right:8px;padding:5px 12px;border-radius:6px;border:1px solid rgba(31,35,40,0.15);background:#f6f8fa;color:#24292f;font:inherit;font-weight:500;cursor:pointer;",
    );
    scheduleButton.addEventListener("click", (event: Event): void => {
        event.preventDefault();
        event.stopPropagation();
        openScheduleOverlay(doc, route, target, sendMessage, now);
    });

    target.button.insertAdjacentElement("beforebegin", scheduleButton);
}

export function mountGitHubSchedule(
    options: ContentOptions = {},
): MountedContent {
    const doc = options.document ?? document;
    const loc = options.location ?? location;
    const sendMessage = options.sendMessage ?? getRuntimeSender();
    const now = options.now ?? ((): Date => new Date());

    let syncing = false;
    const sync = (): void => {
        if (syncing) return;
        syncing = true;
        try {
            const route = parseRoute(loc.pathname);
            if (!route) return;
            if (route.allowComment) {
                const commentTarget = findCommentTarget(doc);
                if (commentTarget) {
                    ensureScheduleButton(
                        doc,
                        route,
                        commentTarget,
                        sendMessage,
                        now,
                    );
                }
            }
            if (route.allowReview) {
                const reviewTarget = findReviewTarget(doc);
                if (reviewTarget) {
                    ensureScheduleButton(
                        doc,
                        route,
                        reviewTarget,
                        sendMessage,
                        now,
                    );
                }
            }
        } finally {
            syncing = false;
        }
    };

    sync();

    const view = doc.defaultView as (Window & typeof globalThis) | null;
    const ObserverCtor =
        view?.MutationObserver ??
        (typeof MutationObserver !== "undefined"
            ? MutationObserver
            : undefined);
    let observer: MutationObserver | undefined;
    if (ObserverCtor && doc.body) {
        observer = new ObserverCtor((): void => {
            sync();
        });
        observer.observe(doc.body, { childList: true, subtree: true });
    }

    doc.addEventListener("turbo:load", sync);
    view?.addEventListener("popstate", sync);

    return {
        sync,
        destroy(): void {
            observer?.disconnect();
            doc.removeEventListener("turbo:load", sync);
            view?.removeEventListener("popstate", sync);
        },
    };
}

if (
    typeof document !== "undefined" &&
    typeof location !== "undefined" &&
    getRuntimeSender() !== undefined
) {
    mountGitHubSchedule();
}
