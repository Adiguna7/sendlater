import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
    type ActionInput,
    API_VERSION,
    type ScheduledAction,
    type User,
} from "@sendlater/shared";
import { Window } from "happy-dom";
import type { Message, MessageResponse } from "../src";
import { mountGitHubSchedule, type SendMessage } from "../src/content";

const FIXTURES_DIR = join(import.meta.dir, "fixtures");

const TEST_USER: User = {
    id: "usr_2Bc4De6Fg8Hi1Jk3Lm5No7Pq",
    object: "user",
    github_login: "Adiguna7",
    notification_topic: null,
};

interface FakeBackground {
    signedIn: boolean;
    scheduled: ActionInput[];
    sendMessage: SendMessage;
}

function createFakeBackground(signedIn = true): FakeBackground {
    const state = {
        signedIn,
        scheduled: [] as ActionInput[],
    };

    const sendMessage: SendMessage = async <M extends Message>(
        message: M,
    ): Promise<MessageResponse<M>> => {
        if (message.type === "current_user") {
            if (!state.signedIn) {
                return {
                    error: {
                        type: "invalid_request_error",
                        code: "authentication_required",
                        message: "Sign in with GitHub first.",
                        param: null,
                    },
                } as MessageResponse<M>;
            }
            return TEST_USER as MessageResponse<M>;
        }
        if (message.type === "sign_in") {
            state.signedIn = true;
            return TEST_USER as MessageResponse<M>;
        }
        if (message.type === "schedule") {
            state.scheduled.push(message.action);
            const created: ScheduledAction = {
                id: "sa_4Kx9mP2vQ8rT1nZ7wY3bL6cD",
                object: "scheduled_action",
                api_version: API_VERSION,
                user: TEST_USER.id,
                created: 1798380600,
                status: "scheduled",
                canceled_at: null,
                cancellation_reason: null,
                skip_reason: null,
                last_error: null,
                result: null,
                ...message.action,
            };
            return created as MessageResponse<M>;
        }
        throw new Error(`Unexpected message: ${message.type}`);
    };

    return {
        get signedIn(): boolean {
            return state.signedIn;
        },
        set signedIn(value: boolean) {
            state.signedIn = value;
        },
        scheduled: state.scheduled,
        sendMessage,
    };
}

async function loadGitHubPage(
    fixtureName: string,
    url: string,
): Promise<{ window: Window; document: Document }> {
    const html = await readFile(join(FIXTURES_DIR, fixtureName), "utf8");
    const win = new Window({ url });
    win.document.write(html);
    return {
        window: win,
        document: win.document as unknown as Document,
    };
}

async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

test("leaves saved GitHub HTML unchanged when GitHub's button is not found", async () => {
    const { window: win, document: doc } = await loadGitHubPage(
        "github-issue-signed-out.html",
        "https://github.com/Adiguna7/sendlater/issues/1",
    );
    try {
        const before = doc.documentElement.outerHTML;
        const bg = createFakeBackground(true);
        const mounted = mountGitHubSchedule({
            document: doc,
            location: { pathname: "/Adiguna7/sendlater/issues/1" },
            sendMessage: bg.sendMessage,
        });
        mounted.sync();
        expect(doc.documentElement.outerHTML).toBe(before);
        expect(doc.querySelectorAll("[data-sendlater-schedule]")).toHaveLength(
            0,
        );
        mounted.destroy();
    } finally {
        await win.happyDOM.close();
    }
});

test("mounts one Schedule button on an issue page, shows Sign in when signed out, then schedules and empties the comment box", async () => {
    const { window: win, document: doc } = await loadGitHubPage(
        "github-issue.html",
        "https://github.com/Adiguna7/sendlater/issues/1",
    );
    try {
        const bg = createFakeBackground(false);
        const fridayNight = new Date(2026, 11, 25, 22, 15, 0, 0);
        const expectedMondayNine = Math.floor(
            new Date(2026, 11, 28, 9, 0, 0, 0).getTime() / 1000,
        );

        const githubCommentBtn = [...doc.querySelectorAll("button")].find(
            (b) => b.textContent?.trim() === "Comment",
        );
        const beforeButtonOuter = githubCommentBtn?.outerHTML;

        const mounted = mountGitHubSchedule({
            document: doc,
            location: { pathname: "/Adiguna7/sendlater/issues/1" },
            sendMessage: bg.sendMessage,
            now: (): Date => fridayNight,
        });
        mounted.sync();
        mounted.sync();

        const scheduleButtons = doc.querySelectorAll(
            "[data-sendlater-schedule]",
        );
        expect(scheduleButtons).toHaveLength(1);
        expect(githubCommentBtn?.outerHTML).toBe(beforeButtonOuter);
        expect(githubCommentBtn?.previousElementSibling).toBe(
            scheduleButtons[0] ?? null,
        );

        const textarea = doc.querySelector(
            "textarea[aria-labelledby='comment-composer-heading']",
        ) as HTMLTextAreaElement;
        textarea.value = "Following up on Monday morning.";

        (scheduleButtons[0] as HTMLButtonElement).click();
        await flushMicrotasks();

        const overlay = doc.querySelector("[data-sendlater-overlay]");
        expect(overlay).not.toBeNull();
        const signInButton = overlay?.querySelector(
            "[data-sendlater-action='sign-in']",
        ) as HTMLButtonElement | null;
        expect(signInButton?.textContent).toBe("Sign in with GitHub");

        signInButton?.click();
        await flushMicrotasks();

        const labels = [...(overlay?.querySelectorAll("label") ?? [])].map(
            (el) => el.textContent?.trim(),
        );
        expect(labels).toContain("Tomorrow 09:00");
        expect(labels).toContain("Next working day 09:00");
        expect(labels).toContain("Custom");

        const nextWorkingRadio = overlay?.querySelector(
            "input[name='preset'][value='next_working_day']",
        ) as HTMLInputElement;
        nextWorkingRadio.checked = true;
        nextWorkingRadio.dispatchEvent(
            new win.Event("change", { bubbles: true }) as unknown as Event,
        );

        const behaviorSelect = overlay?.querySelector(
            "select[name='closed_issue_behavior']",
        ) as HTMLSelectElement;
        expect(behaviorSelect).not.toBeNull();
        behaviorSelect.value = "send";

        const form = overlay?.querySelector(
            "form[data-sendlater-form]",
        ) as HTMLFormElement;
        form.dispatchEvent(
            new win.Event("submit", {
                bubbles: true,
                cancelable: true,
            }) as unknown as Event,
        );
        await flushMicrotasks();

        expect(bg.scheduled).toEqual([
            {
                type: "github_issue_comment",
                github_issue_comment: {
                    repository: "Adiguna7/sendlater",
                    issue_number: 1,
                    body: "Following up on Monday morning.",
                    closed_issue_behavior: "send",
                },
                send_at: expectedMondayNine,
                metadata: {
                    summary:
                        "BE-Contract: Repo scaffold, contract, and storage",
                },
            },
        ]);
        expect(textarea.value).toBe("");
        expect(doc.querySelector("[data-sendlater-overlay]")).toBeNull();

        mounted.destroy();
    } finally {
        await win.happyDOM.close();
    }
});

test("mounts one Schedule button on a PR conversation tab ignoring edit and inline forms and schedules with Tomorrow 09:00", async () => {
    const { window: win, document: doc } = await loadGitHubPage(
        "github-pull-conversation.html",
        "https://github.com/Adiguna7/sendlater/pull/9",
    );
    try {
        const bg = createFakeBackground(true);
        const sundayEvening = new Date(2026, 11, 27, 20, 0, 0, 0);
        const expectedTomorrowNine = Math.floor(
            new Date(2026, 11, 28, 9, 0, 0, 0).getTime() / 1000,
        );

        const mounted = mountGitHubSchedule({
            document: doc,
            location: { pathname: "/Adiguna7/sendlater/pull/9" },
            sendMessage: bg.sendMessage,
            now: (): Date => sundayEvening,
        });

        const scheduleButtons = doc.querySelectorAll(
            "[data-sendlater-schedule]",
        );
        expect(scheduleButtons).toHaveLength(1);
        expect(
            doc.querySelector(".review-thread-reply [data-sendlater-schedule]"),
        ).toBeNull();

        const textarea = doc.querySelector(
            "#new_comment_field",
        ) as HTMLTextAreaElement;
        textarea.value = "Looks ready to merge once CI finishes.";

        (scheduleButtons[0] as HTMLButtonElement).click();
        await flushMicrotasks();

        const form = doc.querySelector(
            "form[data-sendlater-form]",
        ) as HTMLFormElement;
        form.dispatchEvent(
            new win.Event("submit", {
                bubbles: true,
                cancelable: true,
            }) as unknown as Event,
        );
        await flushMicrotasks();

        expect(bg.scheduled).toEqual([
            {
                type: "github_issue_comment",
                github_issue_comment: {
                    repository: "Adiguna7/sendlater",
                    issue_number: 9,
                    body: "Looks ready to merge once CI finishes.",
                    closed_issue_behavior: "skip",
                },
                send_at: expectedTomorrowNine,
                metadata: {
                    summary:
                        "Set up Bun workspaces, the sendlater v1 contract and per-user Durable Objects",
                },
            },
        ]);
        expect(textarea.value).toBe("");

        mounted.destroy();
    } finally {
        await win.happyDOM.close();
    }
});

test("schedules a PR review with Custom time, selected event, summary, and closes the review dialog", async () => {
    const { window: win, document: doc } = await loadGitHubPage(
        "github-pull-review.html",
        "https://github.com/Adiguna7/sendlater/pull/9/files",
    );
    try {
        const bg = createFakeBackground(true);
        const sundayEvening = new Date(2026, 11, 27, 20, 0, 0, 0);
        const expectedCustom = Math.floor(
            new Date(2026, 11, 29, 14, 30, 0, 0).getTime() / 1000,
        );

        const mounted = mountGitHubSchedule({
            document: doc,
            location: { pathname: "/Adiguna7/sendlater/pull/9/files" },
            sendMessage: bg.sendMessage,
            now: (): Date => sundayEvening,
        });

        const scheduleButtons = doc.querySelectorAll(
            "[data-sendlater-schedule]",
        );
        expect(scheduleButtons).toHaveLength(1);

        const reviewDetails = doc.querySelector(
            "details.js-reviews-container",
        ) as HTMLDetailsElement;
        expect(reviewDetails.open).toBe(true);

        const reviewBody = doc.querySelector(
            "#pull_request_review_body",
        ) as HTMLTextAreaElement;
        reviewBody.value = "Please extract the token refresh lock.";

        const rejectRadio = doc.querySelector(
            "input[name='pull_request_review[event]'][value='reject']",
        ) as HTMLInputElement;
        rejectRadio.checked = true;

        (scheduleButtons[0] as HTMLButtonElement).click();
        await flushMicrotasks();

        const overlay = doc.querySelector("[data-sendlater-overlay]");
        const customRadio = overlay?.querySelector(
            "input[name='preset'][value='custom']",
        ) as HTMLInputElement;
        customRadio.checked = true;
        customRadio.dispatchEvent(
            new win.Event("change", { bubbles: true }) as unknown as Event,
        );

        const customInput = overlay?.querySelector(
            "input[name='custom_send_at']",
        ) as HTMLInputElement;
        expect(customInput.hidden).toBe(false);
        customInput.value = "2026-12-29T14:30";

        const behaviorSelect = overlay?.querySelector(
            "select[name='new_commits_behavior']",
        ) as HTMLSelectElement;
        expect(behaviorSelect).not.toBeNull();
        behaviorSelect.value = "send";

        const form = overlay?.querySelector(
            "form[data-sendlater-form]",
        ) as HTMLFormElement;
        form.dispatchEvent(
            new win.Event("submit", {
                bubbles: true,
                cancelable: true,
            }) as unknown as Event,
        );
        await flushMicrotasks();

        expect(bg.scheduled).toEqual([
            {
                type: "github_pull_request_review",
                github_pull_request_review: {
                    repository: "Adiguna7/sendlater",
                    pull_number: 9,
                    event: "request_changes",
                    body: "Please extract the token refresh lock.",
                    new_commits_behavior: "send",
                },
                send_at: expectedCustom,
                metadata: {
                    summary:
                        "Set up Bun workspaces, the sendlater v1 contract and per-user Durable Objects",
                },
            },
        ]);
        expect(reviewDetails.open).toBe(false);
        expect(doc.querySelector("[data-sendlater-overlay]")).toBeNull();

        mounted.destroy();
    } finally {
        await win.happyDOM.close();
    }
});

test("observes dynamically mounted review dialogs, approves with null body, and preserves comment drafts on errors", async () => {
    const { window: win, document: doc } = await loadGitHubPage(
        "github-pull-conversation.html",
        "https://github.com/Adiguna7/sendlater/pull/9",
    );
    try {
        const bg = createFakeBackground(true);
        const sundayEvening = new Date(2026, 11, 27, 20, 0, 0, 0);
        const expectedTomorrowNine = Math.floor(
            new Date(2026, 11, 28, 9, 0, 0, 0).getTime() / 1000,
        );

        const mounted = mountGitHubSchedule({
            document: doc,
            location: { pathname: "/Adiguna7/sendlater/pull/9" },
            sendMessage: bg.sendMessage,
            now: (): Date => sundayEvening,
        });

        const commentBtn = doc.querySelector(
            "[data-sendlater-schedule='comment']",
        ) as HTMLButtonElement;
        commentBtn.click();
        await flushMicrotasks();

        const commentForm = doc.querySelector(
            "form[data-sendlater-form]",
        ) as HTMLFormElement;
        commentForm.dispatchEvent(
            new win.Event("submit", {
                bubbles: true,
                cancelable: true,
            }) as unknown as Event,
        );
        await flushMicrotasks();

        const errorAlert = doc.querySelector("[data-sendlater-error]");
        expect(errorAlert?.textContent).toBe("A comment body is required.");
        expect(bg.scheduled).toHaveLength(0);

        const cancelBtn = doc.querySelector(
            "[data-sendlater-action='cancel']",
        ) as HTMLButtonElement;
        cancelBtn.click();
        expect(doc.querySelector("[data-sendlater-overlay]")).toBeNull();

        const reactDialog = doc.createElement("div");
        reactDialog.setAttribute("role", "dialog");
        let closedByDialogButton = false;
        reactDialog.innerHTML = `
            <button type="button" aria-label="Close">×</button>
            <textarea placeholder="Leave a comment"></textarea>
            <label><input type="radio" name="review_event" value="COMMENT"> Comment</label>
            <label><input type="radio" name="review_event" value="APPROVE" checked> Approve</label>
            <button type="button">Submit review</button>
        `;
        reactDialog
            .querySelector("button[aria-label='Close']")
            ?.addEventListener("click", (): void => {
                closedByDialogButton = true;
            });
        doc.body.appendChild(reactDialog);
        await flushMicrotasks();

        const reviewScheduleBtn = doc.querySelector(
            "[data-sendlater-schedule='review']",
        ) as HTMLButtonElement | null;
        expect(reviewScheduleBtn).not.toBeNull();

        reviewScheduleBtn?.click();
        await flushMicrotasks();

        const reviewOverlayForm = doc.querySelector(
            "form[data-sendlater-form]",
        ) as HTMLFormElement;
        reviewOverlayForm.dispatchEvent(
            new win.Event("submit", {
                bubbles: true,
                cancelable: true,
            }) as unknown as Event,
        );
        await flushMicrotasks();

        expect(bg.scheduled).toEqual([
            {
                type: "github_pull_request_review",
                github_pull_request_review: {
                    repository: "Adiguna7/sendlater",
                    pull_number: 9,
                    event: "approve",
                    body: null,
                    new_commits_behavior: "skip",
                },
                send_at: expectedTomorrowNine,
                metadata: {
                    summary:
                        "Set up Bun workspaces, the sendlater v1 contract and per-user Durable Objects",
                },
            },
        ]);
        expect(closedByDialogButton).toBe(true);

        mounted.destroy();
    } finally {
        await win.happyDOM.close();
    }
});
