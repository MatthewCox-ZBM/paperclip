import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createPluginStreamBus, streamNotificationPublisher } from "../services/plugin-stream-bus.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";

const mockAccess = vi.hoisted(() => ({ decide: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock("../services/authorization.js", () => ({ authorizationService: () => mockAccess }));

const mockRegistry = vi.hoisted(() => ({ getById: vi.fn(), getByKey: vi.fn() }));
vi.mock("../services/plugin-registry.js", () => ({ pluginRegistryService: () => mockRegistry }));
vi.mock("../services/plugin-lifecycle.js", () => ({ pluginLifecycleManager: () => ({ load: vi.fn(), upgrade: vi.fn() }) }));
vi.mock("../services/issues.js", () => ({ issueService: () => ({ getById: vi.fn(), assertCheckoutOwner: vi.fn() }) }));
vi.mock("../services/activity-log.js", () => ({ logActivity: vi.fn() }));
vi.mock("../services/live-events.js", () => ({ publishGlobalLiveEvent: vi.fn() }));

const STREAM_WORKER_ENTRYPOINT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "plugin-worker-stream.cjs");
const PLUGIN_ID = "11111111-1111-4111-8111-111111111111";
const MANIFEST: PaperclipPluginManifestV1 = {
  id: "paperclip.stream-test",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Stream Test",
  description: "Test plugin for the stream bridge",
  author: "Paperclip",
  categories: ["ui"],
  capabilities: ["ui.page.register"],
  entrypoints: { worker: "dist/worker.js" },
};

describe("plugin stream bridge", () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  it("publishes each worker stream notification on the bus under the plugin id, and drops one with no channel or company", () => {
    const bus = createPluginStreamBus();
    const received: unknown[] = [];
    bus.subscribe(PLUGIN_ID, "analyses", "company-1", (event, eventType) => received.push([eventType, event]));
    const publish = streamNotificationPublisher(bus, PLUGIN_ID);

    publish("streams.open", { channel: "analyses", companyId: "company-1" });
    publish("streams.emit", { channel: "analyses", companyId: "company-1", event: { status: "done" } });
    publish("streams.emit", { channel: "analyses", companyId: "", event: { status: "lost" } });
    publish("streams.emit", { companyId: "company-1", event: { status: "lost" } });
    publish("streams.unknown", { channel: "analyses", companyId: "company-1" });
    publish("streams.close", { channel: "analyses", companyId: "company-1" });

    expect(received).toEqual([
      ["open", { channel: "analyses" }],
      ["message", { status: "done" }],
      ["close", { channel: "analyses" }],
    ]);
  });

  it("delivers a worker's stream events to a subscribed client of its company only", async () => {
    const { pluginRoutes } = await import("../routes/plugins.js");
    const { errorHandler } = await import("../middleware/index.js");
    mockRegistry.getById.mockResolvedValue({ id: PLUGIN_ID, pluginKey: MANIFEST.id, status: "ready", manifestJson: MANIFEST });
    mockRegistry.getByKey.mockResolvedValue({ id: PLUGIN_ID, pluginKey: MANIFEST.id, status: "ready", manifestJson: MANIFEST });

    const bus = createPluginStreamBus();
    const manager = createPluginWorkerManager();
    closers.push(() => manager.stopAll());
    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "user-1", source: "local_implicit", isInstanceAdmin: true } as typeof req.actor;
      next();
    });
    app.use("/api", pluginRoutes({} as never, { installPlugin: vi.fn() } as never, undefined, undefined, undefined, {
      workerManager: manager,
      streamBus: bus,
    }));
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const { port } = server.address() as AddressInfo;
    const aborter = new AbortController();
    closers.push(() => { aborter.abort(); server.closeAllConnections(); });
    const response = await fetch(`http://127.0.0.1:${port}/api/plugins/${PLUGIN_ID}/bridge/stream/analyses?companyId=company-1`, {
      signal: aborter.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (marker: string) => {
      while (!text.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${JSON.stringify(marker)}; got ${JSON.stringify(text)}`);
        text += decoder.decode(value, { stream: true });
      }
    };
    await readUntil(":ok\n\n");

    await manager.startWorker(PLUGIN_ID, {
      entrypointPath: STREAM_WORKER_ENTRYPOINT,
      manifest: MANIFEST,
      config: {},
      instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      onStreamNotification: streamNotificationPublisher(bus, PLUGIN_ID),
    });
    await readUntil('event: close\ndata: {"channel":"analyses"}\n\n');

    expect(text).toContain('event: open\ndata: {"channel":"analyses"}\n\n');
    expect(text).toContain('data: {"issueId":"issue-1","status":"done"}\n\n');
    expect(text).toContain('event: close\ndata: {"channel":"analyses"}\n\n');
    expect(text).not.toContain("other-company");
  });
});
