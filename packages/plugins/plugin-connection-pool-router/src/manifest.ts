import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "paperclip.connection-pool-router";

/**
 * A worker-only router: Paperclip hosts the pool's setup and management under Connectors → AI connection pool, and
 * asks this worker which member serves a new task.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "AI connection pool router",
  description: "Routes tasks across the AI connections in a pool, in order or skipping connections near their usage limit.",
  author: "Paperclip contributors",
  categories: ["connector"],
  capabilities: ["ai.connections.route"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  aiConnectionRouter: {
    name: "AI connection pool",
    description: "Share tasks across several AI connections, in order or by remaining usage.",
  },
};

export default manifest;
