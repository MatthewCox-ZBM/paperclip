import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import { PLUGIN_RESERVED_COMPANY_ROUTE_SEGMENTS } from "@paperclipai/shared/constants";
import { ANALYST_AGENT_KEY, CONFIG_KEYS, PAGE_ROUTE } from "../src/constants.js";
import manifest from "../src/manifest.js";

describe("manifest", () => {
  it("passes the host's manifest validation", () => {
    const result = pluginManifestV1Schema.safeParse(manifest);
    expect(result.success ? [] : result.error.issues).toEqual([]);
  });

  it("claims a page route the host doesn't reserve or already serve", () => {
    expect(PLUGIN_RESERVED_COMPANY_ROUTE_SEGMENTS).not.toContain(PAGE_ROUTE);
    expect(PAGE_ROUTE).not.toBe("decisions");
  });
});

describe("the analyst agent and the settings form", () => {
  it("declares the analyst with the model, effort, timeout, status, budget, runner and engine the plans set", () => {
    expect(manifest.capabilities).toEqual(expect.arrayContaining([
      "issue.comments.create", "agents.managed", "agent.sessions.create", "agent.sessions.send", "agent.sessions.close",
    ]));
    expect(manifest.capabilities).not.toContain("issue.comments.create_human_attributed");
    expect(manifest.agents).toHaveLength(1);
    const [analyst] = manifest.agents!;
    expect(analyst).toMatchObject({
      agentKey: ANALYST_AGENT_KEY,
      displayName: "Arbitration Analyst",
      adapterType: "claude_local",
      runner: "legacy",
      adapterConfig: { engine: "cli", model: "claude-opus-5-5", effort: "xhigh", timeoutSec: 1500 },
      status: "idle",
      budgetMonthlyCents: 0,
    });
    expect(analyst.adapterPreference).toBeUndefined();
    expect(analyst.adapterConfig).not.toHaveProperty("command");
    expect(analyst.instructions?.entryFile).toBe("AGENTS.md");
    expect(analyst.instructions?.content).toMatch(/^# Arbitration Analyst\n/);
    expect(analyst.instructions?.content).toContain("## 1. Problem encountered");
    expect(analyst.instructions?.content).not.toContain("{{");
  });

  it("offers Analysis enabled, on by default, Automatic Analysis, off by default, and the analyst's instructions in a text box, with no format the host's validator would refuse", () => {
    const schema = manifest.instanceConfigSchema as { properties: Record<string, Record<string, unknown>> };
    expect(Object.keys(schema.properties)).toEqual([CONFIG_KEYS.analysisEnabled, CONFIG_KEYS.automaticAnalysis, CONFIG_KEYS.analystInstructions]);
    const instructions = schema.properties[CONFIG_KEYS.analystInstructions];
    expect(instructions).toMatchObject({ type: "string", title: "Analyst instructions", default: manifest.agents![0].instructions?.content });
    expect(instructions.maxLength).toBeGreaterThan(200);
    expect(String(instructions.default).length).toBeLessThan(Number(instructions.maxLength));
    expect(schema.properties[CONFIG_KEYS.analysisEnabled]).toMatchObject({ type: "boolean", default: true, title: "Analysis enabled" });
    expect(schema.properties[CONFIG_KEYS.automaticAnalysis]).toMatchObject({ type: "boolean", default: false, title: "Automatic Analysis" });
    expect(JSON.stringify(schema)).not.toContain('"format"');
  });

  it("subscribes to issue events for Automatic Analysis, a capability a board user approves on upgrade", () => {
    expect(manifest.capabilities).toContain("events.subscribe");
  });

  it("is released as 0.7.0 with the same capabilities as 0.4.2, so the reload needs no approval", () => {
    expect(manifest.version).toBe("0.7.0");
    expect([...manifest.capabilities].sort()).toEqual([
      "activity.log.write", "agent.sessions.close", "agent.sessions.create", "agent.sessions.send", "agents.managed", "agents.read",
      "database.namespace.migrate", "database.namespace.read", "database.namespace.write", "events.subscribe", "issue.comments.create",
      "issue.comments.read", "issues.read", "projects.read", "ui.page.register", "ui.sidebar.register",
    ]);
  });

  it("reads the core issue_comments table for the agreement comments, which needs no capability", () => {
    expect(manifest.database?.coreReadTables).toEqual(["issues", "issue_comments"]);
  });

  it("gives the analyst the answering rules every question message carries", async () => {
    const { ANSWERING_RULES } = await import("../src/questions.js");
    const instructions = (manifest.agents![0].instructions?.content ?? "").replace(/\n  /g, " ");
    expect(instructions).toContain("## Questions");
    for (const rule of ANSWERING_RULES) expect(instructions).toContain(rule);
  });
});

describe("database migrations", () => {
  const hash = createHash("sha256").update(manifest.id).digest("hex").slice(0, 10);
  const namespace = `plugin_${manifest.database!.namespaceSlug}_${hash}`;
  const dir = new URL(`../${manifest.database!.migrationsDir}/`, import.meta.url);
  const files = readdirSync(dir).filter((file) => file.endsWith(".sql")).sort();

  it("name only the namespace the host derives for this plugin", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sql = readFileSync(new URL(file, dir), "utf8");
      const schemas = [...sql.matchAll(/\b([a-z_][a-z0-9_]*)\.[a-z_][a-z0-9_]*\b/g)].map((match) => match[1]);
      expect(schemas.filter((schema) => schema !== namespace && schema !== "public")).toEqual([]);
    }
  });

  it("create the reviews table, then the analyses table with at most one running analysis per issue, then record each analysis's origin", () => {
    expect(files).toEqual(["001_decision_reviews.sql", "002_decision_analyses.sql", "003_analysis_origin.sql", "004_analysis_conversations.sql"]);
    expect(readFileSync(new URL(files[2], dir), "utf8")).toContain(`ALTER TABLE ${namespace}.decision_analyses ADD COLUMN origin`);
    expect(readFileSync(new URL(files[0], dir), "utf8")).toContain(`CREATE TABLE ${namespace}.decision_reviews`);
    const analyses = readFileSync(new URL(files[1], dir), "utf8");
    expect(analyses).toContain(`CREATE TABLE ${namespace}.decision_analyses`);
    expect(analyses).toContain(`ON ${namespace}.decision_analyses (issue_id) WHERE status = 'running'`);
  });

  it("then keep each analysis's conversation, marking the ones earlier versions closed, and add one running question per issue", () => {
    const sql = readFileSync(new URL(files[3], dir), "utf8");
    expect(sql).toContain(`ALTER TABLE ${namespace}.decision_analyses ADD COLUMN conversation_closed_at timestamptz, ADD COLUMN adapter_session_id text, ADD COLUMN workspace_cwd text;`);
    expect(sql).toContain(`UPDATE ${namespace}.decision_analyses SET conversation_closed_at = COALESCE(finished_at, created_at) WHERE status = 'done';`);
    expect(sql).toContain(`CREATE TABLE ${namespace}.analysis_questions`);
    expect(sql).toContain(`ON ${namespace}.analysis_questions (issue_id) WHERE status = 'running'`);
  });
});
