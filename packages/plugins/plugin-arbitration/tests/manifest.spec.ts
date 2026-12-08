import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import { PLUGIN_RESERVED_COMPANY_ROUTE_SEGMENTS } from "@paperclipai/shared/constants";
import manifest, { PAGE_ROUTE } from "../src/manifest.js";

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
