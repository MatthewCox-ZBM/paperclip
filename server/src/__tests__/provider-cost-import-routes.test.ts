import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";

const mocks = vi.hoisted(() => ({ organization: vi.fn(), azure: vi.fn(), reclassify: vi.fn() }));
vi.mock("../services/provider-billing-import.js", () => ({ importProviderDailyCosts: mocks.organization }));
vi.mock("../services/azure-foundry-costs.js", () => ({ importAzureFoundryDailyCosts: mocks.azure, reclassifyFoundryRunCosts: mocks.reclassify }));
vi.mock("../routes/ai-connections.js", () => ({ canManageAiConnections: vi.fn() }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({}), costService: () => ({}), financeService: () => ({}), budgetService: () => ({}),
  companyService: () => ({}), agentService: () => ({}), issueService: () => ({}), accessService: () => ({ decide: vi.fn() }),
}));
vi.mock("../services/accounting-integrity.js", () => ({ accountingIntegrityService: () => ({}) }));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({}) }));

const companyId = "11111111-1111-4111-8111-111111111111";
const connectionId = "33333333-3333-4333-8333-333333333333";
const url = `/api/companies/${companyId}/accounting/provider-costs/import`;
function app(role: string) {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => {
    req.actor = { type: "board", source: "session", userId: "alice", companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: role }] } as typeof req.actor;
    next();
  });
  instance.use("/api", costRoutes({} as Db));
  instance.use(errorHandler);
  return instance;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.organization.mockResolvedValue({ daysRead: 2, eventsCreated: 1 });
  mocks.azure.mockResolvedValue({ daysRead: 3, eventsCreated: 2 });
  mocks.reclassify.mockResolvedValue({ dryRun: true, reclassifiedEvents: 3 });
});

describe("provider cost imports", () => {
  const azure = { provider: "azure_foundry", connectionId, from: "2026-12-01", to: "2026-12-04" };

  it("imports a Foundry connection's Azure charges for a company admin, and an organization report the existing way", async () => {
    const imported = await request(app("admin")).post(url).send(azure);
    expect(imported.status).toBe(200);
    expect(imported.body).toEqual({ daysRead: 3, eventsCreated: 2 });
    expect(mocks.azure).toHaveBeenCalledWith(expect.anything(), companyId, azure, "alice");
    expect(mocks.organization).not.toHaveBeenCalled();

    const openai = { provider: "openai", secretId: connectionId, accountId: "org-1", scopeIds: ["proj_1"], from: "2026-12-01", to: "2026-12-03" };
    expect((await request(app("owner")).post(url).send(openai)).body).toEqual({ daysRead: 2, eventsCreated: 1 });
    expect(mocks.organization).toHaveBeenCalledWith(expect.anything(), companyId, openai, "alice");
  });

  it("refuses members who are not admins, and an Azure import without a connection, before importing", async () => {
    expect((await request(app("member")).post(url).send(azure)).status).toBe(403);
    expect((await request(app("admin")).post(url).send({ ...azure, connectionId: undefined })).status).toBe(400);
    expect((await request(app("admin")).post(url).send({ ...azure, to: "2099-01-01" })).status).toBe(400);
    expect(mocks.azure).not.toHaveBeenCalled();
  });
});

describe("Foundry charge reclassification", () => {
  const reclassifyUrl = `/api/companies/${companyId}/accounting/foundry-reclassifications`;
  const period = { connectionId, from: "2026-11-01", to: "2026-12-07", reason: "Runs reached Foundry through Claude Code settings" };

  it("passes a company admin's request on as a dry run unless it asks to apply", async () => {
    const dry = await request(app("admin")).post(reclassifyUrl).send(period);
    expect(dry.status).toBe(200);
    expect(dry.body).toEqual({ dryRun: true, reclassifiedEvents: 3 });
    expect(mocks.reclassify).toHaveBeenCalledWith(expect.anything(), companyId, { ...period, dryRun: true }, "alice");

    expect((await request(app("owner")).post(reclassifyUrl).send({ ...period, dryRun: false })).status).toBe(200);
    expect(mocks.reclassify).toHaveBeenLastCalledWith(expect.anything(), companyId, { ...period, dryRun: false }, "alice");
  });

  it("refuses members who are not admins, and a request without a reason or with an empty period, before changing anything", async () => {
    expect((await request(app("member")).post(reclassifyUrl).send(period)).status).toBe(403);
    expect((await request(app("admin")).post(reclassifyUrl).send({ ...period, reason: " " })).status).toBe(400);
    expect((await request(app("admin")).post(reclassifyUrl).send({ ...period, to: period.from })).status).toBe(400);
    expect((await request(app("admin")).post(reclassifyUrl).send({ ...period, connectionId: "not-a-connection" })).status).toBe(400);
    expect(mocks.reclassify).not.toHaveBeenCalled();
  });
});
