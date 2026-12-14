import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pluginUserSecretGrantRoutes } from "../routes/plugin-user-secret-grants.js";
import { errorHandler } from "../middleware/error-handler.js";

const PLUGIN_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY = "company-1";

const mockGrants = vi.hoisted(() => ({ listSlots: vi.fn(), grant: vi.fn(), revoke: vi.fn() }));
const mockRegistry = vi.hoisted(() => ({ getById: vi.fn(), getByKey: vi.fn() }));
const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/plugin-user-secret-grants.js", () => ({ pluginUserSecretGrantService: () => mockGrants }));
vi.mock("../services/plugin-registry.js", () => ({ pluginRegistryService: () => mockRegistry }));
vi.mock("../services/index.js", () => ({ logActivity: mockLogActivity }));

const boardUser = (userId: string | null) => ({
  type: "board",
  userId,
  source: "session",
  companyIds: [COMPANY],
  memberships: [{ companyId: COMPANY, status: "active", membershipRole: "operator" }],
});

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", pluginUserSecretGrantRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const slot = (granted: boolean) => ({
  definitionId: "def-1", key: "slack_webhook_url", name: "Slack", description: null, hasValue: true, granted,
  grantedAt: granted ? "2026-12-13T21:00:00.000Z" : null,
});

describe("personal secret grant routes", () => {
  beforeEach(() => {
    for (const mock of [...Object.values(mockGrants), ...Object.values(mockRegistry), mockLogActivity]) mock.mockReset();
    mockRegistry.getById.mockResolvedValue({
      id: PLUGIN_ID, pluginKey: "paperclip.event-webhooks", manifestJson: { capabilities: ["secrets.read-user-ref"] },
    });
    mockGrants.listSlots.mockResolvedValue([slot(false)]);
    mockGrants.grant.mockResolvedValue({ slot: slot(true), changed: true });
    mockGrants.revoke.mockResolvedValue({ slot: slot(false), changed: true });
  });

  it("grants and revokes for the signed-in member only, whatever user the request names, and logs each change", async () => {
    const app = createApp(boardUser("user-1"));
    const path = `/api/companies/${COMPANY}/plugins/${PLUGIN_ID}/me/secret-grants/slack_webhook_url`;

    const granted = await request(app).put(path).query({ userId: "user-2" }).send({ userId: "user-2" });
    expect(granted.status).toBe(200);
    expect(granted.body).toMatchObject({ key: "slack_webhook_url", granted: true });
    expect(mockGrants.grant).toHaveBeenCalledWith({ companyId: COMPANY, pluginId: PLUGIN_ID, userId: "user-1" }, "slack_webhook_url");

    const revoked = await request(app).delete(path).send({ userId: "user-2" });
    expect(revoked.status).toBe(200);
    expect(mockGrants.revoke).toHaveBeenCalledWith({ companyId: COMPANY, pluginId: PLUGIN_ID, userId: "user-1" }, "slack_webhook_url");

    expect(mockLogActivity.mock.calls.map(([, entry]) => [entry.action, entry.actorId])).toEqual([
      ["plugin.user_secret_grant.granted", "user-1"],
      ["plugin.user_secret_grant.revoked", "user-1"],
    ]);
  });

  it("lists the signed-in member's own slots", async () => {
    const res = await request(createApp(boardUser("user-1"))).get(`/api/companies/${COMPANY}/plugins/${PLUGIN_ID}/me/secret-grants`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([slot(false)]);
    expect(mockGrants.listSlots).toHaveBeenCalledWith({ companyId: COMPANY, pluginId: PLUGIN_ID, userId: "user-1" });
  });

  it("refuses an agent, a board actor without a user, and a company the member doesn't belong to", async () => {
    const path = (company: string) => `/api/companies/${company}/plugins/${PLUGIN_ID}/me/secret-grants/slack_webhook_url`;
    const agent = { type: "agent", agentId: "agent-1", companyId: COMPANY, source: "agent_key" };

    expect((await request(createApp(agent)).put(path(COMPANY)).send({})).status).toBe(403);
    expect((await request(createApp(boardUser(null))).put(path(COMPANY)).send({})).status).toBe(401);
    expect((await request(createApp(boardUser("user-1"))).put(path("company-2")).send({})).status).toBe(403);
    expect(mockGrants.grant).not.toHaveBeenCalled();
  });

  it("refuses a grant to a plugin that doesn't use personal secrets", async () => {
    mockRegistry.getById.mockResolvedValue({ id: PLUGIN_ID, pluginKey: "paperclip.other", manifestJson: { capabilities: [] } });
    const res = await request(createApp(boardUser("user-1")))
      .put(`/api/companies/${COMPANY}/plugins/${PLUGIN_ID}/me/secret-grants/slack_webhook_url`).send({});
    expect(res.status).toBe(422);
    expect(mockGrants.grant).not.toHaveBeenCalled();
  });
});
