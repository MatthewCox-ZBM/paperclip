import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, budgetEvaluationWork, companies, companyMemberships, costAdjustments, costEvents, createDb, financeEvents,
  heartbeatRuns, providerBillingSnapshots, toolConnections,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { HttpError } from "../errors.js";
import { accountingIntegrityService } from "../services/accounting-integrity.js";
import { AzureCliTokenError, setDefaultAzureCliTokenSourceForTests, type AzureCliTokenSource } from "../services/azure-cli-token.js";
import {
  fetchAzureFoundryDailyCosts,
  foundryResourceSubdomain,
  importAzureFoundryDailyCosts,
  locateFoundryResource,
  reclassifyFoundryRunCosts,
  type AzureArmCall,
} from "../services/azure-foundry-costs.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { financeService } from "../services/finance.js";

const SUBSCRIPTION = "0b1f6c1e-1111-4222-8333-444455556666";
const RESOURCE = { id: `/subscriptions/${SUBSCRIPTION}/resourceGroups/Team-AI/providers/Microsoft.CognitiveServices/accounts/my-res`, name: "my-res", subscriptionId: SUBSCRIPTION };
const COST_URL = `https://management.azure.com/subscriptions/${SUBSCRIPTION}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`;
const GRAPH_URL = "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01";

type Row = [cost: number, usageDate: number, currency: string];
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
const costPage = (rows: Row[], nextLink?: string) => json({ properties: {
  nextLink: nextLink ?? null,
  columns: [{ name: "Cost", type: "Number" }, { name: "UsageDate", type: "Number" }, { name: "Currency", type: "String" }],
  rows,
} });

/** Azure Resource Manager as a test scripts it: Resource Graph finds `my-res`, Cost Management answers from `pages`. */
function fakeAzure(pages: Array<() => Response>, graph: () => Response = () => json({ count: 1, data: [RESOURCE] })) {
  const requests: Array<{ url: string; body: any; authorization: string | null }> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get("authorization") });
    if (url === GRAPH_URL) return graph();
    const page = pages.shift();
    if (!page) throw new Error(`unexpected request ${url}`);
    return page();
  });
  return { fetcher: fetcher as unknown as typeof fetch, requests };
}
function tokens(): AzureCliTokenSource & { forget: ReturnType<typeof vi.fn> } {
  return { getToken: vi.fn(async () => "arm-token"), forget: vi.fn() };
}
const call = (fetcher: typeof fetch, source = tokens()): AzureArmCall =>
  ({ fetcher, tokens: source, token: "arm-token", tenantId: "contoso.onmicrosoft.com", signal: AbortSignal.timeout(10_000) });
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as HttpError);

describe("a Foundry connection's Azure resource", () => {
  it("is named by the custom subdomain of its endpoint, and only an Azure resource endpoint names one", () => {
    expect(foundryResourceSubdomain("https://my-res.services.ai.azure.com")).toBe("my-res");
    expect(foundryResourceSubdomain("https://My-Res.cognitiveservices.azure.com/")).toBe("my-res");
    expect(foundryResourceSubdomain("https://my-res.openai.azure.com")).toBe("my-res");
    expect(foundryResourceSubdomain("https://gateway.example.com")).toBeUndefined();
    expect(foundryResourceSubdomain("https://team.my-res.services.ai.azure.com")).toBeUndefined();
    expect(foundryResourceSubdomain(undefined)).toBeUndefined();
  });

  it("is found through Resource Graph among the subscriptions the host's sign-in can read", async () => {
    const azure = fakeAzure([]);
    expect(await locateFoundryResource(call(azure.fetcher), "my-res")).toEqual(RESOURCE);
    expect(azure.requests[0]).toMatchObject({ url: GRAPH_URL, authorization: "Bearer arm-token" });
    expect(azure.requests[0]!.body.query).toContain("tolower(tostring(properties.customSubDomainName)) == 'my-res'");

    const unseen = fakeAzure([], () => json({ count: 0, data: [] }));
    expect((await failure(locateFoundryResource(call(unseen.fetcher), "my-res"))).message)
      .toBe("The Azure CLI sign-in on the Paperclip host cannot see the Foundry resource my-res. It needs the Reader role on the resource or its subscription.");
  });
});

describe("Azure's daily charges for a Foundry resource", () => {
  it("reads each day's usage charges in USD for the resource alone, with a day without charges as zero", async () => {
    const azure = fakeAzure([() => costPage([[1.5, 20261202, "USD"], [2.25, 20261202, "USD"], [1.23e-7, 20261204, "USD"]])]);
    expect(await fetchAzureFoundryDailyCosts(call(azure.fetcher), RESOURCE, { from: "2026-12-01", to: "2026-12-05" })).toEqual([
      { day: "2026-12-01", scopeId: "my-res", amountCents: "0.0000000" },
      { day: "2026-12-02", scopeId: "my-res", amountCents: "375.0000000" },
      { day: "2026-12-03", scopeId: "my-res", amountCents: "0.0000000" },
      { day: "2026-12-04", scopeId: "my-res", amountCents: "0.0000123" },
    ]);
    // The resource's own usage, by day, over the requested days; `to` is exclusive.
    expect(azure.requests[0]).toMatchObject({ url: COST_URL, authorization: "Bearer arm-token", body: {
      type: "ActualCost", timeframe: "Custom", timePeriod: { from: "2026-12-01T00:00:00Z", to: "2026-12-04T23:59:59Z" },
      dataset: { granularity: "Daily", aggregation: { cost: { name: "Cost", function: "Sum" } }, filter: { and: [
        { dimensions: { name: "ResourceId", operator: "In", values: [RESOURCE.id.toLowerCase()] } },
        { dimensions: { name: "ChargeType", operator: "In", values: ["Usage"] } },
      ] } },
    } });
  });

  it("follows every page before answering, and refuses a page outside Azure Resource Manager", async () => {
    const next = `${COST_URL}&$skiptoken=page2`;
    const azure = fakeAzure([() => costPage([[1, 20261201, "USD"]], next), () => costPage([[2, 20261202, "USD"]])]);
    expect((await fetchAzureFoundryDailyCosts(call(azure.fetcher), RESOURCE, { from: "2026-12-01", to: "2026-12-03" })).map(day => day.amountCents))
      .toEqual(["100.0000000", "200.0000000"]);
    expect(azure.requests.map(entry => entry.url)).toEqual([COST_URL, next]);

    const elsewhere = fakeAzure([() => costPage([], "https://attacker.example/next")]);
    expect((await failure(fetchAzureFoundryDailyCosts(call(elsewhere.fetcher), RESOURCE, { from: "2026-12-01", to: "2026-12-02" }))).message)
      .toBe("Azure Cost Management returned an invalid next page.");
  });

  it("refuses a day outside the period, a currency other than USD, and a negative charge", async () => {
    const period = { from: "2026-12-01", to: "2026-12-02" };
    for (const [rows, message] of [
      [[[1, 20261130, "USD"]], "Azure Cost Management returned a day outside the requested period."],
      [[[1, 20261201, "EUR"]], "Only USD provider cost reports are supported."],
      [[[-1, 20261201, "USD"]], "Azure Cost Management returned an invalid charge."],
    ] as Array<[Row[], string]>) {
      expect((await failure(fetchAzureFoundryDailyCosts(call(fakeAzure([() => costPage(rows)]).fetcher), RESOURCE, period))).message).toBe(message);
    }
  });

  it("tells the operator what Azure needs when it throttles, refuses access, or refuses the token", async () => {
    const period = { from: "2026-12-01", to: "2026-12-02" };
    const throttled = await failure(fetchAzureFoundryDailyCosts(call(fakeAzure([() => new Response("{}", { status: 429, headers: {
      "x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after": "12", "retry-after": "5",
    } })]).fetcher), RESOURCE, period));
    expect(throttled).toMatchObject({ status: 429, message: "Azure Cost Management is limiting requests. Try again in 12 seconds." });

    const denied = await failure(fetchAzureFoundryDailyCosts(call(fakeAzure([() => new Response("{}", { status: 403 })]).fetcher), RESOURCE, period));
    expect(denied).toMatchObject({ status: 422, message: `The Azure CLI sign-in on the Paperclip host cannot read costs for subscription ${SUBSCRIPTION}. It needs the Cost Management Reader or Reader role there.` });

    const source = tokens();
    const refused = await failure(fetchAzureFoundryDailyCosts(call(fakeAzure([() => new Response("{}", { status: 401 })]).fetcher, source), RESOURCE, period));
    expect(refused).toMatchObject({ status: 422, details: { code: "azure_token_refused" } });
    expect(source.forget).toHaveBeenCalledWith("arm-token", "contoso.onmicrosoft.com");
  });
});

describe("importing a Foundry connection's Azure charges", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  const companyId = randomUUID(), otherCompanyId = randomUUID(), owner = "foundry-owner";
  let connectionId = "";

  beforeAll(async () => {
    // Saving a Foundry connection checks nothing on the network; the host's Foundry token source stays a fake.
    setDefaultAzureCliTokenSourceForTests({ getToken: async () => "foundry-token", forget: () => undefined });
    home = await mkdtemp(path.join(os.tmpdir(), "azure-foundry-costs-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    database = await startEmbeddedPostgresTestDatabase("azure-foundry-costs-db-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([{ id: companyId, name: "Foundry costs", issuePrefix: "FDC" }, { id: otherCompanyId, name: "Other", issuePrefix: "OTH" }]);
    await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
    const saved = await aiConnectionService(db).save(companyId, owner, {
      provider: "anthropic", method: "api_key", name: "Company Foundry", ownership: "shared", allAgents: true, agentIds: [],
      routing: { kind: "azure_foundry", protocol: "messages", auth: "azure_cli", tenantId: "contoso.onmicrosoft.com",
        baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-sonnet-5-5" }] },
    }, "");
    connectionId = saved.connectionId;
  }, 90_000);
  afterAll(async () => {
    setDefaultAzureCliTokenSourceForTests(undefined);
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });

  const period = { provider: "azure_foundry", from: "2026-12-01", to: "2026-12-04" } as const;
  const importWith = (rows: Row[], source = tokens()) => {
    const azure = fakeAzure([() => costPage(rows)]);
    return { azure, result: importAzureFoundryDailyCosts(db, companyId, { ...period, connectionId }, "alice", { tokens: source, fetch: azure.fetcher }) };
  };

  it("records each day's charges once, as provider-reported debits apart from spend, and later only the corrections", async () => {
    const source = tokens();
    const first = importWith([[12.5, 20261201, "USD"], [3.2, 20261203, "USD"]], source);
    expect(await first.result).toEqual({ daysRead: 3, eventsCreated: 2 });
    // The ARM token is for the connection's tenant.
    expect(source.getToken).toHaveBeenCalledWith("contoso.onmicrosoft.com");

    const snapshots = await db.select().from(providerBillingSnapshots).where(eq(providerBillingSnapshots.companyId, companyId));
    expect(snapshots.map(row => [row.provider, row.accountId, row.scopeId, row.day, row.amountCents]).sort()).toEqual([
      ["azure_foundry", SUBSCRIPTION, "my-res", "2026-12-01", "1250.0000000"],
      ["azure_foundry", SUBSCRIPTION, "my-res", "2026-12-02", "0.0000000"],
      ["azure_foundry", SUBSCRIPTION, "my-res", "2026-12-03", "320.0000000"],
    ]);
    const events = async () => db.select().from(financeEvents).where(eq(financeEvents.companyId, companyId));
    expect((await events()).map(event => [event.biller, event.direction, event.amountCents, event.description]).sort()).toEqual([
      ["azure_foundry", "debit", 1250, "azure_foundry cost report · my-res · 2026-12-01"],
      ["azure_foundry", "debit", 320, "azure_foundry cost report · my-res · 2026-12-03"],
    ]);
    // The report is shown as provider-reported, never as spend.
    const summary = await financeService(db).summary(companyId);
    expect(summary).toMatchObject({ providerReportedCentsExact: "1570.0000000", debitCentsExact: "0.0000000" });

    // Azure settled more on the 1st and less on the 3rd: a debit and a credit for the differences, nothing else.
    expect(await importWith([[13.5, 20261201, "USD"], [3, 20261203, "USD"]]).result).toEqual({ daysRead: 3, eventsCreated: 2 });
    const corrections = (await events()).filter(event => event.description?.endsWith("(correction)"));
    expect(corrections.map(event => [event.direction, event.amountCents, event.description]).sort()).toEqual([
      ["credit", 20, "azure_foundry cost report · my-res · 2026-12-03 (correction)"],
      ["debit", 100, "azure_foundry cost report · my-res · 2026-12-01 (correction)"],
    ]);
    expect(await importWith([[13.5, 20261201, "USD"], [3, 20261203, "USD"]]).result).toEqual({ daysRead: 3, eventsCreated: 0 });
    expect((await financeService(db).summary(companyId)).providerReportedCentsExact).toBe("1650.0000000");
  });

  it("imports only for the company's own Foundry connections, whose endpoint names an Azure resource", async () => {
    const azure = fakeAzure([]);
    const attempt = (company: string, id: string) => failure(importAzureFoundryDailyCosts(db, company, { ...period, connectionId: id }, "alice", { tokens: tokens(), fetch: azure.fetcher }));
    expect(await attempt(otherCompanyId, connectionId)).toMatchObject({ status: 404, message: "Azure AI Foundry connection not found" });
    expect(await attempt(companyId, randomUUID())).toMatchObject({ status: 404 });

    const [row] = await db.select().from(toolConnections).where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, connectionId)));
    const config = row!.config as { ai: { routing: Record<string, unknown> } };
    try {
      await db.update(toolConnections).set({ config: { ...config, ai: { ...config.ai, routing: { ...config.ai.routing, baseUrl: "https://gateway.example.com" } } } })
        .where(eq(toolConnections.id, connectionId));
      expect(await attempt(companyId, connectionId)).toMatchObject({ status: 422, details: { code: "azure_resource_not_found" } });
    } finally {
      await db.update(toolConnections).set({ config: row!.config }).where(eq(toolConnections.id, connectionId));
    }
    expect(azure.requests).toHaveLength(0);
  });

  it("asks for az login on the host when its Azure CLI cannot issue a token, before calling Azure", async () => {
    const signedOut: AzureCliTokenSource = { getToken: async () => { throw new AzureCliTokenError("azure_cli_signed_out", "fixed"); }, forget: () => undefined };
    const { azure, result } = importWith([], signedOut);
    expect(await failure(result)).toMatchObject({ status: 422, details: { code: "azure_cli_unavailable", azureCli: "azure_cli_signed_out" } });
    expect(azure.requests).toHaveLength(0);
  });

  describe("reclassifying agent run charges that reached Foundry before its connection", () => {
    const agentId = randomUUID();
    const runs = { split: randomUUID(), single: randomUUID(), unpriced: randomUUID(), otherModel: randomUUID(), later: randomUUID(), metered: randomUUID() };
    const subscription = { provider: "anthropic", biller: "anthropic", billingType: "subscription_included" } as const;
    const period = { connectionId: "", from: "2026-11-01", to: "2026-12-01", reason: "Claude Code's Foundry settings sent these runs" };
    const charges = async (runId: string) => (await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, runId)))
      .sort((a, b) => a.idempotencyKey!.localeCompare(b.idempotencyKey!));

    beforeAll(async () => {
      period.connectionId = connectionId;
      await db.insert(agents).values({ id: agentId, companyId, name: "Builder", role: "engineer", status: "idle", adapterType: "claude_local" });
      const usage = (model: string, tokens: [number, number, number], extra: Record<string, unknown> = {}) => ({
        ...subscription, model, inputTokens: tokens[0], cachedInputTokens: tokens[1], outputTokens: tokens[2], costStatus: "reported", ...extra,
      });
      const usageJson: Record<string, Record<string, unknown>> = {
        // Two models: Opus reported $0.40 and Haiku the rest of the run's $0.50.
        [runs.split]: usage("claude-opus-5-5", [150, 300, 30], { costUsd: 0.5, cacheAdjustedCostUsd: 0.5, usageByModel: [
          { model: "claude-opus-5-5", usage: { inputTokens: 100, cachedInputTokens: 200, outputTokens: 20 }, costUsd: 0.4 },
          { model: "claude-haiku-5-5", usage: { inputTokens: 50, cachedInputTokens: 100, outputTokens: 10 }, costUsd: 0.1 },
        ] }),
        [runs.single]: usage("claude-sonnet-5-5", [10, 20, 5], { costUsd: 0.123456 }),
        [runs.unpriced]: usage("claude-sonnet-5-5", [1, 1, 1]),
        [runs.otherModel]: usage("claude-sonnet-5-5", [1, 1, 1], { costUsd: 1 }),
        [runs.later]: usage("claude-sonnet-5-5", [1, 1, 1], { costUsd: 2 }),
        [runs.metered]: usage("claude-sonnet-5-5", [1, 1, 1], { costUsd: 3, biller: "azure_foundry", billingType: "metered_api" }),
      };
      await db.insert(heartbeatRuns).values(Object.entries(usageJson).map(([id, json]) => ({
        id, companyId, agentId, invocationSource: "on_demand", status: "succeeded",
        costAccountedAt: new Date(), accountingProjectionVersion: "v2", usageJson: json,
      })));
      const charge = (runId: string, key: string, model: string, tokens: [number, number, number], at: string,
        extra: Partial<typeof costEvents.$inferInsert> = {}): typeof costEvents.$inferInsert => ({
        companyId, agentId, heartbeatRunId: runId, usageKind: "agent", idempotencyKey: `heartbeat:${runId}:${key}`, ...subscription,
        model, inputTokens: tokens[0], cachedInputTokens: tokens[1], outputTokens: tokens[2], costCents: 0, reportedCostCents: "0",
        costStatus: "reported", pricingProvenance: { source: "provider_reported", version: "accounting-receipt/v1" }, occurredAt: new Date(at), ...extra,
      });
      await db.insert(costEvents).values([
        charge(runs.split, "model:0", "claude-opus-5-5", [100, 200, 20], "2026-11-15T10:00:00Z"),
        charge(runs.split, "model:1", "claude-haiku-5-5", [50, 100, 10], "2026-11-15T10:00:00Z"),
        charge(runs.single, "final", "claude-sonnet-5-5", [10, 20, 5], "2026-11-20T10:00:00Z"),
        charge(runs.unpriced, "final", "claude-sonnet-5-5", [1, 1, 1], "2026-11-21T10:00:00Z"),
        // Recorded under another model than its run's usage names.
        charge(runs.otherModel, "final", "claude-opus-5-5", [1, 1, 1], "2026-11-22T10:00:00Z"),
        charge(runs.later, "final", "claude-sonnet-5-5", [1, 1, 1], "2026-12-01T00:00:00Z"),
        charge(runs.metered, "final", "claude-sonnet-5-5", [1, 1, 1], "2026-11-23T10:00:00Z",
          { biller: "azure_foundry", billingType: "metered_api", costCents: 300, reportedCostCents: "300" }),
      ]);
    });

    const expected = (dryRun: boolean) => ({
      dryRun, connectionId, from: "2026-11-01", to: "2026-12-01", matchedEvents: 5, reclassifiedEvents: 3, totalCents: "62.3456000",
      agents: [{ agentId, events: 3, cents: "62.3456000" }], months: [{ month: "2026-11", events: 3, cents: "62.3456000" }], skippedEvents: 2,
    });

    it("reports, in a dry run, each subscription charge in the period at the cost its run reported, split per model, and changes nothing", async () => {
      const result = await reclassifyFoundryRunCosts(db, companyId, period, "alice");
      expect(result).toMatchObject(expected(true));
      expect(result.skipped.map(entry => [entry.runId, entry.reason]).sort()).toEqual([
        [runs.otherModel, "usage_mismatch"], [runs.unpriced, "no_reported_cost"],
      ].sort());
      expect((await charges(runs.split)).map(row => [row.biller, row.costCents])).toEqual([["anthropic", 0], ["anthropic", 0]]);
      expect(await db.select().from(costAdjustments).where(eq(costAdjustments.companyId, companyId))).toEqual([]);
    });

    it("re-records them as metered Foundry charges with their previous values kept, once, and accounting still matches the runs", async () => {
      expect(await reclassifyFoundryRunCosts(db, companyId, { ...period, dryRun: false }, "alice")).toMatchObject(expected(false));

      expect((await charges(runs.split)).map(row => [row.model, row.biller, row.billingType, row.costCents, row.reportedCostCents, row.costStatus]))
        .toEqual([
          ["claude-opus-5-5", "azure_foundry", "metered_api", 40, "0.0000000", "reported"],
          ["claude-haiku-5-5", "azure_foundry", "metered_api", 10, "0.0000000", "reported"],
        ]);
      const [single] = await charges(runs.single);
      expect(single).toMatchObject({ biller: "azure_foundry", billingType: "metered_api", costCents: 12.3456 });
      expect(single!.pricingProvenance).toMatchObject({ source: "provider_reported", version: "accounting-receipt/v1" });
      expect(String(single!.pricingProvenance?.evidence)).toContain("https://my-res.services.ai.azure.com");
      // Skipped, outside the period, or metered already: left as they were.
      for (const runId of [runs.unpriced, runs.otherModel, runs.later]) {
        expect((await charges(runId)).map(row => [row.biller, row.costCents])).toEqual([["anthropic", 0]]);
      }
      expect((await charges(runs.metered)).map(row => [row.biller, row.costCents])).toEqual([["azure_foundry", 300]]);

      const adjustments = await db.select().from(costAdjustments).where(eq(costAdjustments.companyId, companyId));
      expect(adjustments.map(row => [row.previousCents, row.correctedCents, row.previousStatus, row.reason, row.actorId]).sort()).toEqual([
        ["0.0000000", "10.0000000", "reported", period.reason, "alice"],
        ["0.0000000", "12.3456000", "reported", period.reason, "alice"],
        ["0.0000000", "40.0000000", "reported", period.reason, "alice"],
      ]);
      expect(adjustments.every(row => row.idempotencyKey === `foundry-reclassification:${row.costEventId}`)).toBe(true);
      const activity = await db.select().from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "accounting.foundry_costs_reclassified")));
      expect(activity).toHaveLength(1);
      expect(activity[0]!.details).toMatchObject({ connectionId, reclassifiedEvents: 3, totalCents: "62.3456000",
        reclassifiedFrom: { biller: "anthropic", billingType: "subscription_included" }, reclassifiedTo: { biller: "azure_foundry", billingType: "metered_api" } });
      expect((await db.select().from(budgetEvaluationWork)).some(row => row.companyId === companyId && row.agentId === agentId)).toBe(true);

      // The charges' reported cost is still the runs' receipts, so inspection finds no mismatch.
      const inspection = await accountingIntegrityService(db).inspect(companyId);
      expect(inspection.findings.filter(finding => finding.kind === "receipt_mismatch" && (Object.values(runs) as string[]).includes(finding.entityId))).toEqual([]);

      // Running it again matches only what it skipped.
      expect(await reclassifyFoundryRunCosts(db, companyId, { ...period, dryRun: false }, "alice"))
        .toMatchObject({ matchedEvents: 2, reclassifiedEvents: 0, totalCents: "0.0000000", skippedEvents: 2 });
      expect(await db.select().from(costAdjustments).where(eq(costAdjustments.companyId, companyId))).toHaveLength(3);
    });

    it("works only with the company's own Foundry connection", async () => {
      expect(await failure(reclassifyFoundryRunCosts(db, otherCompanyId, period, "alice"))).toMatchObject({ status: 404 });
      expect(await failure(reclassifyFoundryRunCosts(db, companyId, { ...period, connectionId: randomUUID() }, "alice"))).toMatchObject({ status: 404 });
    });
  });
});
