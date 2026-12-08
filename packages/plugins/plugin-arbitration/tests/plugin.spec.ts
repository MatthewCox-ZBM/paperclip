import { beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest, { DATA_KEYS } from "../src/manifest.js";
import plugin, { ISSUE_PAGE_SIZE, parseProjectFilter } from "../src/worker.js";
import type { ExchangeView, RecordsView } from "../src/views.js";
import {
  ARBITER,
  COMPANY,
  COORDINATOR,
  OTHER_PROJECT,
  PROJECT,
  agent,
  agreementComments,
  agreementIssue,
  auditIssue,
  decisionComments,
  decisionIssue,
  issue,
  plainIssue,
  project,
} from "./fixtures.js";

let harness: TestHarness;

beforeEach(async () => {
  harness = createTestHarness({ manifest });
  harness.seed({
    issues: [decisionIssue, auditIssue, agreementIssue, plainIssue],
    issueComments: [...decisionComments, ...agreementComments],
    projects: [project(PROJECT, "HL7 v2 auto-enrollment"), project(OTHER_PROJECT, "Shoulder registry")],
    agents: [agent(ARBITER, "Arbiter"), agent(COORDINATOR, "Coordinator")],
  });
  await plugin.definition.setup(harness.ctx);
});

describe("records", () => {
  it("lists every labelled record with project counts", async () => {
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.total).toBe(5);
    expect(view.rows.map((row) => row.id)).toEqual(["d1", "a1", "i1:bbbbbbbb", "i1:aaaaaaaa", "i1:cccccccc"]);
    expect(view.noProjectCount).toBe(1);
    expect(view.projects).toEqual([
      { id: PROJECT, name: "HL7 v2 auto-enrollment", count: 1 },
      { id: OTHER_PROJECT, name: "Shoulder registry", count: 3 },
    ]);
    expect(view.agents.map((entry) => entry.name).sort()).toEqual(["Arbiter", "Coordinator"]);
  });

  it("filters by the project label, and by no project", async () => {
    const one = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, project: PROJECT });
    expect(one.rows.map((row) => row.id)).toEqual(["d1"]);
    const none = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, project: "none" });
    expect(none.rows.map((row) => row.id)).toEqual(["a1"]);
    expect(none.total).toBe(5);
  });

  it("pages through more issues than one list call returns", async () => {
    const filler = Array.from({ length: ISSUE_PAGE_SIZE }, (_, index) => issue({ id: `f${index}` }));
    harness.seed({ issues: filler });
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.total).toBe(5);
  });

  it("names a project the company no longer lists", async () => {
    harness.seed({ issues: [issue({ id: "d9", kvLabels: { "arbitration.kind": "decision", "arbitration.project": "33333333-3333-4333-8333-333333333333" } })] });
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.projects.at(-1)).toEqual({ id: "33333333-3333-4333-8333-333333333333", name: "Unknown project 33333333", count: 1 });
  });

  it("requires a company", async () => {
    await expect(harness.getData(DATA_KEYS.records, {})).rejects.toThrow("companyId is required");
  });
});

describe("exchange", () => {
  it("returns a decision's record, project name and exchange", async () => {
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "d1" });
    expect(view.record).toMatchObject({ id: "d1", state: "decided", option: "A" });
    expect(view.projectName).toBe("HL7 v2 auto-enrollment");
    expect(view.entries.map((entry) => entry.id)).toEqual(["d1:description", "c-verdict-1", "c-proposal-2", "c-verdict-2"]);
  });

  it("returns one agreement of an item issue, focused", async () => {
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "aaaaaaaa" });
    expect(view.record).toMatchObject({ id: "i1:aaaaaaaa", party: "reviewer" });
    expect(view.projectName).toBe("Shoulder registry");
    expect(view.entries.filter((entry) => entry.focus)).toHaveLength(1);
  });

  it("refuses an issue with no record, an agreement without its comment, and a malformed comment id", async () => {
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "p1" })).rejects.toThrow("No Arbitration record");
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1" })).rejects.toThrow("name its comment");
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "abc" })).rejects.toThrow("first 8 characters");
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "eeeeeeee" })).rejects.toThrow("No agreement eeeeeeee");
  });

  it("refuses another company's issue", async () => {
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: "company-2", issueId: "d1" })).rejects.toThrow("No Arbitration record");
  });
});

describe("parseProjectFilter", () => {
  it("reads all, none and a project id", () => {
    expect(parseProjectFilter(null)).toEqual({ kind: "all" });
    expect(parseProjectFilter("all")).toEqual({ kind: "all" });
    expect(parseProjectFilter("none")).toEqual({ kind: "none" });
    expect(parseProjectFilter(PROJECT)).toEqual({ kind: "project", projectId: PROJECT });
  });
});
