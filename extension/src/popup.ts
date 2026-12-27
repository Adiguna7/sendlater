import type { ErrorResponse, User } from "@sendlater/shared";
import type { Message } from "./index";

const main = document.querySelector("main") as HTMLElement;

function send(message: Message): Promise<User | ErrorResponse> {
    return browser.runtime.sendMessage(message);
}

function renderSignedIn(user: User): void {
    const login = document.createElement("p");
    login.textContent = `Signed in as ${user.github_login}`;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Sign out";
    button.addEventListener("click", async (): Promise<void> => {
        button.disabled = true;
        await send({ type: "sign_out" });
        renderSignedOut();
    });
    main.replaceChildren(login, button);
}

function renderSignedOut(message?: string): void {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Sign in with GitHub";
    button.addEventListener("click", async (): Promise<void> => {
        button.disabled = true;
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
    });
    const error = document.createElement("p");
    error.setAttribute("role", "alert");
    error.textContent = message ?? "";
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
