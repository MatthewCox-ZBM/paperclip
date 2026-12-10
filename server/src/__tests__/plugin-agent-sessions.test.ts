import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishLiveEvent } from "../services/live-events.js";
import { heartbeatRuns } from "@paperclipai/db";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { homedir } from "node:os";
import { setImmediate } from "node:timers/promises";

const { readSettings, resolveSecretVersion } = vi.hoisted(() => ({
  readSettings: vi.fn(async () => ({ censorUsernameInLogs: true })),
  resolveSecretVersion: vi.fn(async ({ material }: { material: { synthetic: string } }) => material.synthetic),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getGeneral: readSettings }),
}));
vi.mock("../secrets/provider-registry.js", () => ({ getSecretProvider: () => ({
  createSecret: async ({ value }: { value: string }) => ({ material: { synthetic: value } }),
  resolveVersion: resolveSecretVersion,
}) }));

const mockWakeup = vi.hoisted(() => vi.fn());
const mockHeartbeatService = vi.hoisted(() => vi.fn(() => ({ wakeup: mockWakeup })));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: mockHeartbeatService,
}));

const issueServiceOverride = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));

vi.mock("../services/issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issues.js")>();
  return {
    ...actual,
    issueService: ((...args: Parameters<typeof actual.issueService>) =>
      issueServiceOverride.current ?? actual.issueService(...args)) as typeof actual.issueService,
  };
});

import { buildHostServices } from "../services/plugin-host-services.js";
import { createPluginWorkerHandle } from "../services/plugin-worker-manager.js";
import { createHostClientHandlers, type HostServices } from "@paperclipai/plugin-sdk";
import { PLUGIN_SESSION_MESSAGE_MAX_CHARS, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SESSION_EVENT_WORKER_ENTRYPOINT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "plugin-worker-session-event-scope.cjs",
);

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: async () => {},
        subscribe: () => {},
        clear: () => {},
      };
    },
  } as any;
}

function createSessionLookupDb(session: {
  id: string;
  companyId: string;
  agentId: string;
  taskKey: string;
}) {
  const query = {
    from: () => query,
    where: () => query,
    then: (resolve: (rows: typeof session[]) => unknown) => Promise.resolve(resolve([session])),
  };
  return {
    select: () => query,
  } as never;
}

function createRunRedactionDb(
  session: Parameters<typeof createSessionLookupDb>[0],
  run: { sessionIdAfter?: string | null; contextSnapshot?: unknown } = {},
) {
  let contextSnapshot: unknown = run.contextSnapshot ?? {};
  const db = {
    select: () => ({ from: (table: unknown) => {
      const rows = () => table === heartbeatRuns ? [{ contextSnapshot, sessionIdAfter: run.sessionIdAfter ?? null }] : [session];
      const query = { where: () => query, for: () => query,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve) };
      return query;
    } }),
    update: () => ({ set: (value: { contextSnapshot: unknown }) => ({ where: async () => { contextSnapshot = value.contextSnapshot; } }) }),
    transaction: async (callback: (tx: unknown) => unknown) => callback(db),
  };
  return db;
}

describe("plugin agent sessions", () => {
  beforeEach(() => {
    readSettings.mockReset().mockResolvedValue({ censorUsernameInLogs: true });
    resolveSecretVersion.mockReset().mockImplementation(async ({ material }) => material.synthetic);
  });
  it("redacts registered native run secrets before notifying the plugin worker", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    const db = createRunRedactionDb(session);
    const secret = "synthetic-registered-run-secret";
    await createRunSecretRedactionRegistry(db as never).register(session.companyId, "run-1", secret);
    const notifyWorker = vi.fn();
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      const native = { runId: "run-1", seq: 1, message: `output ${secret}`, payload: {
        prpEvent: { payload: { text: `output ${secret}`, apiKey: "unregistered-credential", cwd: `${homedir()}/synthetic` } },
      } };
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: native });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      const delivered = notifyWorker.mock.calls[0][1];
      expect(JSON.stringify(delivered)).not.toContain(secret);
      expect(JSON.stringify(delivered)).not.toContain("unregistered-credential");
      expect(JSON.stringify(delivered)).not.toContain(`${homedir()}/synthetic`);
      expect(delivered.message).toBe(`output ${REDACTED_EVENT_VALUE}`);
      expect(native.message).toContain(secret);
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.log",
        payload: { runId: "run-1", seq: 2, chunk: `legacy ${secret}` } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledTimes(2));
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: `done ${secret}` } });
      await vi.waitFor(() => expect(notifyWorker.mock.calls.at(-1)![1].eventType).toBe("done"));
      expect(notifyWorker).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(notifyWorker.mock.calls)).not.toContain(secret);
      expect(notifyWorker.mock.calls.at(-1)![1].message).toBe(`done ${REDACTED_EVENT_VALUE}`);
    } finally { services.dispose(); }
  });

  it.each(["settings", "registered secret"])("ends plugin delivery with a safe error when final-status %s redaction fails", async source => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    const db = createRunRedactionDb(session);
    const secret = "synthetic-final-run-secret";
    await createRunSecretRedactionRegistry(db as never).register(session.companyId, "run-1", secret);
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      if (source === "settings") readSettings.mockRejectedValueOnce(new Error(`unavailable ${secret}`));
      else resolveSecretVersion.mockRejectedValueOnce(new Error(`unavailable ${secret}`));
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: `done ${secret}` } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      expect(notifyWorker).toHaveBeenCalledWith("agents.sessions.event", {
        sessionId: session.id, companyId: session.companyId, runId: "run-1", seq: 0, eventType: "error", stream: "system",
        message: "Run event delivery unavailable", payload: { reason: "delivery_unavailable" },
      });
      expect(JSON.stringify(notifyWorker.mock.calls)).not.toContain(secret);
      readSettings.mockClear();
      resolveSecretVersion.mockClear();
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event",
        payload: { runId: "run-1", seq: 2, message: `later ${secret}` } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: `later ${secret}` } });
      await setImmediate();
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(readSettings).not.toHaveBeenCalled();
      expect(resolveSecretVersion).not.toHaveBeenCalled();
    } finally { services.dispose(); }
  });

  it("finishes an expired plugin subscription with a delivery error", async () => {
    vi.useFakeTimers();
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      await vi.advanceTimersByTimeAsync(30 * 60 * 1_000);
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({ eventType: "error", payload: { reason: "delivery_unavailable" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: "late result" } });
      await vi.advanceTimersByTimeAsync(30 * 60 * 1_000);
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(readSettings).not.toHaveBeenCalled();
    } finally {
      services.dispose();
      vi.useRealTimers();
    }
  });

  it("cannot notify a disposed plugin when an earlier redaction read settles", async () => {
    let release!: (value: { censorUsernameInLogs: boolean }) => void;
    readSettings.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
    publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 1 } });
    await vi.waitFor(() => expect(readSettings).toHaveBeenCalledOnce());
    services.dispose();
    readSettings.mockClear();
    release({ censorUsernameInLogs: true });
    await setImmediate();
    publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status", payload: { runId: "run-1", status: "succeeded" } });
    await setImmediate();
    expect(notifyWorker).not.toHaveBeenCalled();
    expect(readSettings).not.toHaveBeenCalled();
  });
  it("delivers the message body in wake context and returns final assistant text on done", async () => {
    const companyId = "company-1";
    const agentId = "agent-1";
    const sessionId = "session-1";
    const notifyWorker = vi.fn();
    mockWakeup.mockReset();
    mockWakeup.mockResolvedValue({ id: "run-1" });

    const services = buildHostServices(
      createSessionLookupDb({
        id: sessionId,
        companyId,
        agentId,
        taskKey: "plugin:paperclip.gateway:session:session-1",
      }),
      "plugin-record-id",
      "paperclip.gateway",
      createEventBusStub(),
      notifyWorker,
    );

    await expect(
      services.agentSessions.sendMessage({
        sessionId,
        companyId,
        prompt: "hello",
        reason: "gateway_chat_message",
      }),
    ).resolves.toEqual({ runId: "run-1" });

    expect(mockWakeup).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        payload: { prompt: "hello" },
        contextSnapshot: {
          taskKey: "plugin:paperclip.gateway:session:session-1",
          wakeReason: "gateway_chat_message",
          wakeSource: "automation",
          wakeTriggerDetail: "system",
          paperclipAgentMessage: {
            text: "hello",
            source: "plugin_session",
            pluginKey: "paperclip.gateway",
            sessionId,
          },
        },
      }),
    );

    publishLiveEvent({
      companyId,
      type: "heartbeat.run.status",
      payload: {
        runId: "run-1",
        status: "succeeded",
        finalText: "Hello! How can I help?",
      },
    });

    await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledWith(
      "agents.sessions.event",
      expect.objectContaining({
        sessionId,
        runId: "run-1",
        eventType: "done",
        message: "Hello! How can I help?",
      }),
    ));

    services.dispose();
  });

  it("ends a run's session events with the company, the adapter's session id and the run's folder", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    const db = createRunRedactionDb(session, {
      sessionIdAfter: "provider-session-1",
      contextSnapshot: { paperclipWorkspace: { cwd: "/srv/paperclip/workspaces/agent-1" } },
    });
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 1, message: "working" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({ companyId: session.companyId, eventType: "chunk" });
      expect(notifyWorker.mock.calls[0][1]).not.toHaveProperty("adapterSessionId");
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status", payload: { runId: "run-1", status: "running" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledTimes(2));
      expect(notifyWorker.mock.calls[1][1]).toMatchObject({ companyId: session.companyId, eventType: "status" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status", payload: { runId: "run-1", status: "succeeded", finalText: "reply" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledTimes(3));
      expect(notifyWorker.mock.calls[2][1]).toMatchObject({
        sessionId: session.id,
        companyId: session.companyId,
        runId: "run-1",
        eventType: "done",
        message: "reply",
        adapterSessionId: "provider-session-1",
        workspaceCwd: "/srv/paperclip/workspaces/agent-1",
      });
    } finally { services.dispose(); }
  });

  it("ends a run's session events with null session fields when the run row has none", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createRunRedactionDb(session) as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status", payload: { runId: "run-1", status: "failed" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({
        companyId: session.companyId, eventType: "error", message: "Run failed", adapterSessionId: null, workspaceCwd: null,
      });
    } finally { services.dispose(); }
  });

  it("scopes each session event to the session's company, so its callback's database calls pass while an issue event's invocation is open", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.arbitration:session:analysis-1" };
    const manifest: PaperclipPluginManifestV1 = {
      id: "paperclip.arbitration", apiVersion: 1, version: "1.0.0", displayName: "Arbitration", description: "Test",
      author: "Paperclip", categories: ["ui"], capabilities: ["database.namespace.read"], entrypoints: { worker: "dist/worker.js" },
    };
    const dbQuery = vi.fn(async () => ({ rows: [] }));
    const handle = createPluginWorkerHandle(manifest.id, {
      entrypointPath: SESSION_EVENT_WORKER_ENTRYPOINT,
      manifest,
      config: {},
      instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: createHostClientHandlers({
        pluginId: manifest.id,
        capabilities: manifest.capabilities,
        services: { db: { query: dbQuery } } as unknown as HostServices,
      }),
    });
    await handle.start();
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const services = buildHostServices(
      createRunRedactionDb(session) as never, "plugin-record-id", manifest.id, createEventBusStub(),
      (method, params) => handle.notify(method, params),
    );
    try {
      handle.notify("onEvent", { event: {
        eventId: "event-1", eventType: "issue.updated", occurredAt: "2026-12-10T00:00:00.000Z",
        companyId: session.companyId, entityId: "issue-1", entityType: "issue", payload: {},
      } });
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: "reply" } });
      await vi.waitFor(() => expect(dbQuery).toHaveBeenCalledOnce(), { timeout: 3_000 });
      expect(dbQuery).toHaveBeenCalledWith({ sql: "SELECT 1", params: [] });
    } finally {
      services.dispose();
      await handle.stop().catch(() => undefined);
    }
  });

  it("refuses a session message over the plugin limit with its size and starts no run, and passes one at the limit whole", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.arbitration:session:session-1" };
    mockWakeup.mockReset();
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.arbitration", createEventBusStub());
    try {
      await expect(services.agentSessions.sendMessage({
        sessionId: session.id, companyId: session.companyId, prompt: "x".repeat(PLUGIN_SESSION_MESSAGE_MAX_CHARS + 1),
      })).rejects.toThrow(`Session message is ${PLUGIN_SESSION_MESSAGE_MAX_CHARS + 1} characters, over the ${PLUGIN_SESSION_MESSAGE_MAX_CHARS} the host passes to an agent`);
      expect(mockWakeup).not.toHaveBeenCalled();

      const prompt = "x".repeat(PLUGIN_SESSION_MESSAGE_MAX_CHARS);
      await expect(services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt }))
        .resolves.toEqual({ runId: "run-1" });
      expect(mockWakeup).toHaveBeenCalledOnce();
      expect(mockWakeup.mock.calls[0][1].contextSnapshot.paperclipAgentMessage).toMatchObject({ text: prompt, source: "plugin_session" });
    } finally {
      services.dispose();
    }
  });

  it("masks the run secrets registered for an issue in the comments a plugin reads, as the issue API does", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "off");
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.arbitration:session:session-1" };
    const secret = "synthetic-issue-run-secret";
    const db = createRunRedactionDb(session);
    await createRunSecretRedactionRegistry(db as never).register(session.companyId, "run-1", secret);
    const createdAt = new Date("2026-12-10T00:00:00.000Z");
    issueServiceOverride.current = {
      getById: async () => ({ id: "issue-1", companyId: session.companyId }),
      listComments: async () => [
        { id: "comment-1", issueId: "issue-1", companyId: session.companyId, body: `token ${secret}`, createdAt },
      ],
    };
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.arbitration", createEventBusStub());
    try {
      const comments = await services.issues.listComments({ issueId: "issue-1", companyId: session.companyId });
      expect(comments).toEqual([expect.objectContaining({ id: "comment-1", body: `token ${REDACTED_EVENT_VALUE}`, createdAt })]);
      expect(JSON.stringify(comments)).not.toContain(secret);
    } finally {
      services.dispose();
      issueServiceOverride.current = null;
      vi.unstubAllEnvs();
    }
  });
});
