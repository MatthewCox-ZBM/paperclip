// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonSchemaNode } from "./JsonSchemaForm";
import { PluginConfigForm, schemaForFields } from "./PluginConfigForm";

const mockPluginsApi = vi.hoisted(() => ({ saveConfig: vi.fn(), testConfig: vi.fn() }));
vi.mock("@/api/plugins", () => ({ pluginsApi: mockPluginsApi }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const schema: JsonSchemaNode = {
  type: "object",
  required: ["webhooks", "inboundBaseUrl"],
  properties: {
    webhooks: { type: "array", title: "Outbound list", items: { type: "string" } },
    inboundBaseUrl: { type: "string", title: "Inbound base URL" },
  },
};

describe("schemaForFields", () => {
  it("keeps only the given top-level properties and required names", () => {
    expect(schemaForFields(schema, ["inboundBaseUrl"])).toEqual({
      type: "object",
      required: ["inboundBaseUrl"],
      properties: { inboundBaseUrl: { type: "string", title: "Inbound base URL" } },
    });
    expect(schemaForFields(schema)).toBe(schema);
  });
});

describe("PluginConfigForm with fields", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient();
    mockPluginsApi.saveConfig.mockImplementation(async (_pluginId: string, _companyId: string, configJson: Record<string, unknown>) => ({ configJson }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  function render(initialValues: Record<string, unknown>, onSaved = vi.fn()) {
    return act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PluginConfigForm
            pluginId="plugin-1"
            companyId="company-1"
            schema={schema}
            initialValues={initialValues}
            needsInitialSave={false}
            fields={["inboundBaseUrl"]}
            prepareSave={(config) => ({ ...config, prepared: true })}
            onSaved={onSaved}
          />
        </QueryClientProvider>,
      );
    });
  }

  async function typeBaseUrl(value: string) {
    const input = container.querySelector<HTMLInputElement>("input");
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, value);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function save() {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save Configuration");
    await act(async () => button!.click());
  }

  it("shows only the given fields and saves them over the other saved values, after prepareSave", async () => {
    const onSaved = vi.fn();
    await render({ webhooks: ["a"], inboundBaseUrl: "https://old.example.com" }, onSaved);
    expect(container.textContent).toContain("Inbound base URL");
    expect(container.textContent).not.toContain("Outbound list");

    await typeBaseUrl("https://new.example.com");
    await save();

    const saved = { webhooks: ["a"], inboundBaseUrl: "https://new.example.com", prepared: true };
    expect(mockPluginsApi.saveConfig).toHaveBeenCalledWith("plugin-1", "company-1", saved);
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it("keeps a hidden field's newest saved value, not the copy the form loaded", async () => {
    await render({ webhooks: ["a"], inboundBaseUrl: "https://old.example.com" });
    // Another form on the page saved the hidden field since this one loaded.
    await render({ webhooks: ["b"], inboundBaseUrl: "https://old.example.com" });

    await typeBaseUrl("https://new.example.com");
    await save();

    expect(mockPluginsApi.saveConfig).toHaveBeenCalledWith("plugin-1", "company-1", {
      webhooks: ["b"], inboundBaseUrl: "https://new.example.com", prepared: true,
    });
  });
});
