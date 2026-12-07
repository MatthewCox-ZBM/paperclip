import { Router } from "express";
import type { FoundryToolsProxy } from "../services/foundry-tools-proxy.js";

/**
 * Azure AI Foundry for the tools a run starts, through this host's Azure CLI sign-in: `/<tool>/anthropic/v1/messages`
 * and `/<tool>/providers/microsoft/v1/systemone`. Authenticated by the run's Paperclip-signed tools token, never board
 * cookies or agent API keys; each call is recorded as a cost event on the run (see services/foundry-tools-proxy.ts).
 */
export function foundryToolsProxyRoutes(proxy: FoundryToolsProxy) {
  const router = Router();
  router.all("/:tool/*subpath", async (req, res) => {
    const params = req.params as Record<string, string | string[]>;
    const tool = typeof params.tool === "string" ? params.tool : "";
    const raw = params.subpath;
    const subpath = Array.isArray(raw) ? raw.join("/") : raw ?? "";
    await proxy.handle(req, res, tool, subpath);
  });
  return router;
}
