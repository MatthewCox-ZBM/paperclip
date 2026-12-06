import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { routeAiConnection } from "./routing.js";

/** Stateless: the host keeps the cursor, task pins, and authorization, and passes what routing needs on each call. */
const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("connection pool router ready");
  },
  async onHealth() {
    return { status: "ok", message: "Connection pool router ready" };
  },
  async onRouteAiConnection(request) {
    return routeAiConnection(request);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
