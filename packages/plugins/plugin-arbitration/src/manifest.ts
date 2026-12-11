import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import {
  ANALYST_AGENT_KEY,
  ANALYST_INSTRUCTIONS_ENTRY_FILE,
  ANALYST_INSTRUCTIONS_MAX_CHARS,
  CONFIG_KEYS,
  PAGE_ROUTE,
  PLUGIN_ID,
} from "./constants.js";
import { SHIPPED_ANALYST_INSTRUCTIONS } from "./instructions.js";

export const ANALYST_MODEL = "claude-opus-5-5";
export const ANALYST_EFFORT = "xhigh";
export const ANALYST_TIMEOUT_SEC = 1500;
export const ANALYST_RUNNER = "legacy";
export const ANALYST_ENGINE = "cli";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.7.0",
  displayName: "Arbitration",
  description: "Lists the decisions your agents made, per project, from the Arbitration labels your team's tooling writes on issues, shows each decision's full exchange, records your review of it (approved or flagged, with an optional note), and has its own analyst agent post a synopsis of a decision on the decision's issue without waking any agent: on request, or automatically when a decision reaches a state you review, if you switch Automatic Analysis on.",
  author: "Paperclip contributors",
  categories: ["ui"],
  capabilities: [
    "issues.read",
    "issue.comments.read",
    "issue.comments.create",
    "projects.read",
    "agents.read",
    "agents.managed",
    "events.subscribe",
    "agent.sessions.create",
    "agent.sessions.send",
    "agent.sessions.close",
    "activity.log.write",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "ui.page.register",
    "ui.sidebar.register",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      [CONFIG_KEYS.analysisEnabled]: {
        type: "boolean",
        title: "Analysis enabled",
        description: "Shows the Analyze button on decision records. Save these settings once for the company: the plugin posts an analysis after the click, and Paperclip allows that only for a company with saved settings.",
        default: true,
      },
      [CONFIG_KEYS.automaticAnalysis]: {
        type: "boolean",
        title: "Automatic Analysis",
        description: "Has the analyst analyze a decision, with no click, each time its state changes to decided, answered, overruled, developer, reserved or exhausted, once per state. Each analysis is one Opus run. An analysis of a decision still open (developer, reserved, exhausted) is posted in its thread without asking. Needs Analysis enabled.",
        default: false,
      },
      [CONFIG_KEYS.analystInstructions]: {
        type: "string",
        title: "Analyst instructions",
        description: "The Arbitration Analyst's instructions (its AGENTS.md), filled with the ones this plugin version ships. The plugin writes the saved text to the analyst when you save, when the plugin starts, and before each analysis or question, so an edit made on the analyst's own agent page is replaced. A saved text stays in force when the plugin is upgraded: empty this box and save to use the instructions the plugin ships. The paperclipai arbitration instructions commands show, set and reset it from the command line.",
        default: SHIPPED_ANALYST_INSTRUCTIONS,
        maxLength: ANALYST_INSTRUCTIONS_MAX_CHARS,
      },
    },
  },
  database: {
    namespaceSlug: "arbitration",
    migrationsDir: "migrations",
    coreReadTables: ["issues", "issue_comments"],
  },
  agents: [
    {
      agentKey: ANALYST_AGENT_KEY,
      displayName: "Arbitration Analyst",
      role: "researcher",
      title: "Decision analyst",
      icon: "search",
      capabilities: "Reads one Arbitration decision's issue and comments and replies with a synopsis: the problem, each rejected proposal and why, and the approved proposal with its justification. Read only; the Arbitration plugin posts the synopsis.",
      adapterType: "claude_local",
      runner: ANALYST_RUNNER,
      adapterConfig: {
        engine: ANALYST_ENGINE,
        model: ANALYST_MODEL,
        effort: ANALYST_EFFORT,
        timeoutSec: ANALYST_TIMEOUT_SEC,
      },
      status: "idle",
      budgetMonthlyCents: 0,
      instructions: {
        entryFile: ANALYST_INSTRUCTIONS_ENTRY_FILE,
        content: SHIPPED_ANALYST_INSTRUCTIONS,
      },
    },
  ],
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
