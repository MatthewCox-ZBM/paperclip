import { Router } from "express";
import type { FoundryInferenceProxy } from "../services/foundry-inference-proxy.js";

/**
 * Azure AI Foundry inference for agents whose AI connection uses this host's Azure CLI sign-in. Authenticated by the
 * run's Paperclip-signed proxy token, never board cookies or agent API keys; every request re-admits the run's
 * connection selection (see services/foundry-inference-proxy.ts).
 */
export function foundryInferenceProxyRoutes(proxy: FoundryInferenceProxy) {
  const router = Router();
  router.all("/v1/*subpath", async (req, res) => {
    const raw = (req.params as Record<string, string | string[]>).subpath;
    const subpath = Array.isArray(raw) ? raw.join("/") : raw ?? "";
    await proxy.handle(req, res, subpath);
  });
  return router;
}
