import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "paperclip.arbitration";
export const PAGE_ROUTE = "arbitration";
export const DATA_KEYS = {
  records: "records",
  exchange: "exchange",
} as const;

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Arbitration",
  description: "Lists the decisions your agents made, per project, from the Arbitration labels your team's tooling writes on issues, and shows each decision's full exchange for review.",
  author: "Paperclip contributors",
  categories: ["ui"],
  capabilities: [
    "issues.read",
    "issue.comments.read",
    "projects.read",
    "agents.read",
    "ui.page.register",
    "ui.sidebar.register",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  ui: {
    slots: [
      {
        type: "page",
        id: "arbitration-page",
        displayName: "Arbitration",
        exportName: "ArbitrationPage",
        routePath: PAGE_ROUTE,
      },
      {
        type: "sidebar",
        id: "arbitration-sidebar-link",
        displayName: "Arbitration",
        exportName: "ArbitrationSidebarLink",
      },
    ],
  },
};

export default manifest;
