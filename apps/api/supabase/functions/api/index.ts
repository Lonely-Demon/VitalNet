import app from "./app.ts";
import { stripFunctionPrefix } from "./_shared/functionPrefix.ts";

// Rewrite the gateway path before Hono matches routes.
Deno.serve((request) => app.fetch(stripFunctionPrefix(request)));

export default { fetch: (request: Request) => app.fetch(stripFunctionPrefix(request)) };
