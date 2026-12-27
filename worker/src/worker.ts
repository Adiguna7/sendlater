import {
    type DeliveryEnv,
    handleDelivery,
    handleFailDelivery,
} from "./deliveries";
import { sessionError, signIn, signOut } from "./sessions";

export { UserStore } from "./user-store";

export default {
    async fetch(request: Request, env: DeliveryEnv): Promise<Response> {
        const path = new URL(request.url).pathname;
        try {
            if (path === "/v1/sessions" && request.method === "POST")
                return await signIn(request, env);
            if (path === "/v1/sessions/current" && request.method === "DELETE")
                return await signOut(request, env);
            if (path === "/v1/deliveries" && request.method === "POST")
                return await handleDelivery(request, env);
            if (path === "/v1/deliveries/failed" && request.method === "POST")
                return await handleFailDelivery(request, env);
            return new Response(null, { status: 404 });
        } catch (error) {
            return sessionError(error);
        }
    },
} satisfies ExportedHandler<DeliveryEnv>;
