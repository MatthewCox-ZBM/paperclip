import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import { PLUGIN_RESERVED_COMPANY_ROUTE_SEGMENTS } from "@paperclipai/shared/constants";
import { PAGE_ROUTE } from "../src/constants.js";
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

  it("create the reviews table, then the analyses table with at most one running analysis per issue", () => {
    expect(files).toEqual(["001_decision_reviews.sql", "002_decision_analyses.sql"]);
    expect(readFileSync(new URL(files[0], dir), "utf8")).toContain(`CREATE TABLE ${namespace}.decision_reviews`);
    const analyses = readFileSync(new URL(files[1], dir), "utf8");
    expect(analyses).toContain(`CREATE TABLE ${namespace}.decision_analyses`);
    expect(analyses).toContain(`ON ${namespace}.decision_analyses (issue_id) WHERE status = 'running'`);
  });
});
