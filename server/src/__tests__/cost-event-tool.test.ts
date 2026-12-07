import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, activityLog, createDb } from "@paperclipai/db";
import { costService, createCostEventInTransaction } from "../services/costs.ts";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("cost event tool", () => {
  let db!: ReturnType<typeof createDb>;
  let costs!: ReturnType<typeof costService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cost-event-tool-");
    db = createDb(tempDb.connectionString);
    costs = costService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", requireBoardApprovalForNewAgents: false,
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder qa", role: "engineer", status: "active",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const receipt = {
      agentId, provider: "anthropic", biller: "azure_foundry", billingType: "metered_api" as const,
      model: "claude-haiku-4-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, costCents: 1, occurredAt: new Date(),
    };
    return { companyId, agentId, receipt };
  }

  it("records the tool a receipt names and reports it apart from the harness's usage of the same model", async () => {
    const { companyId, agentId, receipt } = await seed();
    const harness = await costs.createEvent(companyId, receipt);
    const typing = await costs.createEvent(companyId, { ...receipt, tool: "browser-testing", costCents: 2 });

    expect(harness.tool).toBeNull();
    expect(typing.tool).toBe("browser-testing");
    const rows = await costs.byAgentModel(companyId);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.tool === null)).toMatchObject({ agentId, model: "claude-haiku-4-5", costCents: 1, eventCount: 1 });
    expect(rows.find(row => row.tool === "browser-testing")).toMatchObject({ agentId, model: "claude-haiku-4-5", costCents: 2, eventCount: 1 });
  });

  it("refuses a tool name outside the pattern", async () => {
    const { companyId, receipt } = await seed();
    await expect(costs.createEvent(companyId, { ...receipt, tool: "Browser Testing" })).rejects.toMatchObject({ status: 422 });
  });

  it("refuses a tool on Paperclip's own service receipts", async () => {
    const { companyId, receipt } = await seed();
    await expect(createCostEventInTransaction(db, companyId, {
      ...receipt, agentId: null, usageKind: "decision", responsibleUserId: null, tool: "browser-testing",
    })).rejects.toMatchObject({ status: 422 });
  });

  it("refuses a tool the database check rejects even when validation is bypassed", async () => {
    const { companyId, agentId } = await seed();
    await expect(db.insert(costEvents).values({
      companyId, agentId: null, usageKind: "decision", provider: "microsoft", biller: "azure_foundry",
      model: "decision-model-1", costCents: 0, occurredAt: new Date(), tool: "browser-testing",
    })).rejects.toThrow();
    await expect(db.insert(costEvents).values({
      companyId, agentId, provider: "anthropic", biller: "azure_foundry",
      model: "claude-haiku-4-5", costCents: 0, occurredAt: new Date(), tool: "Browser Testing",
    })).rejects.toThrow();
  });

  it("treats an absent and a null tool as the same receipt, and a tool as part of the receipt", async () => {
    const { companyId, receipt } = await seed();
    const first = await costs.createEvent(companyId, { ...receipt, idempotencyKey: "replay-1" });
    // Absent and null hash alike, so a receipt from before the tool column replays onto the same event.
    const replay = await costs.createEvent(companyId, { ...receipt, idempotencyKey: "replay-1", tool: null });
    expect(replay.id).toBe(first.id);
    expect(replay.receiptHash).toBe(first.receiptHash);
    await expect(costs.createEvent(companyId, { ...receipt, idempotencyKey: "replay-1", tool: "browser-testing" }))
      .rejects.toMatchObject({ status: 409 });
  });
});
