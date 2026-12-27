import { createEvent, type Outcome } from "@sendlater/shared";

export async function notify(
    topic: string | null | undefined,
    id: string,
    outcome: Outcome,
): Promise<void> {
    const event = createEvent(id, outcome);
    const body = JSON.stringify(event);
    console.log(body);
    if (!topic) return;
    try {
        const response = await fetch(
            `https://ntfy.sh/${encodeURIComponent(topic)}`,
            {
                method: "POST",
                body,
                redirect: "error",
                signal: AbortSignal.timeout(8000),
            },
        );
        if (!response.ok)
            console.error("Notification failed", event.id, response.status);
    } catch {
        console.error("Notification failed", event.id);
    }
}
