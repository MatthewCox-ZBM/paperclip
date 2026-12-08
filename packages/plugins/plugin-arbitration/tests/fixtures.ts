import type { Agent, Issue, IssueComment, Project } from "@paperclipai/plugin-sdk";

export const COMPANY = "company-1";
export const PROJECT = "11111111-1111-4111-8111-111111111111";
export const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";
export const ARBITER = "agent-arbiter";
export const COORDINATOR = "agent-coordinator";

export function issue(overrides: Partial<Issue> & { id: string }): Issue {
  return {
    companyId: COMPANY,
    identifier: `HLA-${overrides.id}`,
    title: `Issue ${overrides.id}`,
    description: null,
    status: "done",
    projectId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: null,
    kvLabels: {},
    createdAt: new Date("2026-12-08T10:00:00Z"),
    updatedAt: new Date("2026-12-08T12:00:00Z"),
    ...overrides,
  } as unknown as Issue;
}

export function comment(overrides: Partial<IssueComment> & { id: string; issueId: string }): IssueComment {
  return {
    companyId: COMPANY,
    authorType: "agent",
    authorAgentId: ARBITER,
    authorUserId: null,
    createdByRunId: null,
    body: `Comment ${overrides.id}`,
    presentation: null,
    metadata: null,
    kvLabels: {},
    createdAt: new Date("2026-12-08T11:00:00Z"),
    updatedAt: new Date("2026-12-08T11:00:00Z"),
    ...overrides,
  } as unknown as IssueComment;
}

export function project(id: string, name: string): Project {
  return { id, companyId: COMPANY, name, status: "planned" } as unknown as Project;
}

export function agent(id: string, name: string): Agent {
  return { id, companyId: COMPANY, name, role: "engineer", title: null, status: "idle" } as unknown as Agent;
}

export const decisionIssue = issue({
  id: "d1",
  title: "Decision: qa-48 Decision 5",
  description: "<!-- hl7-task arbiter qa-48-20261208T213001 -->\nProposal 1 text",
  createdByAgentId: COORDINATOR,
  assigneeAgentId: ARBITER,
  kvLabels: {
    "arbitration.kind": "decision",
    "arbitration.state": "decided",
    "arbitration.proposal": "2",
    "arbitration.option": "A",
    "arbitration.subject": "qa-48",
    "arbitration.subject_issue": "HLA-1286",
    "arbitration.project": PROJECT,
  },
  updatedAt: new Date("2026-12-08T21:30:00Z"),
});

export const decisionComments = [
  comment({
    id: "c-verdict-2",
    issueId: "d1",
    body: "Verdict on proposal 2",
    createdByRunId: "run-2",
    kvLabels: { "arbitration.step": "verdict", "arbitration.verdict": "decided", "arbitration.proposal": "2", "arbitration.option": "A" },
    createdAt: new Date("2026-12-08T21:29:00Z"),
  }),
  comment({
    id: "c-proposal-2",
    issueId: "d1",
    authorAgentId: COORDINATOR,
    body: "Proposal 2 text",
    kvLabels: { "arbitration.step": "proposal", "arbitration.proposal": "2" },
    createdAt: new Date("2026-12-08T21:10:00Z"),
  }),
  comment({
    id: "c-verdict-1",
    issueId: "d1",
    body: "Verdict on proposal 1",
    kvLabels: { "arbitration.step": "verdict", "arbitration.verdict": "rejected", "arbitration.proposal": "1" },
    createdAt: new Date("2026-12-08T21:00:00Z"),
  }),
];

export const auditIssue = issue({
  id: "a1",
  title: "Audit: qa-71's release decisions",
  kvLabels: {
    "arbitration.kind": "audit",
    "arbitration.state": "ruled",
    "arbitration.flagged": "none",
    "arbitration.subject": "qa-71",
  },
  updatedAt: new Date("2026-12-08T20:16:00Z"),
});

export const agreementIssue = issue({
  id: "i1",
  title: "10.114 Draft and Proposed",
  projectId: OTHER_PROJECT,
  kvLabels: {
    "arbitration.kind": "agreement",
    "arbitration.agreements": "aaaaaaaa,bbbbbbbb,cccccccc,short",
    "arbitration.subject": "10.114",
    "arbitration.project": OTHER_PROJECT,
  },
});

export const agreementComments = [
  comment({
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    issueId: "i1",
    authorAgentId: COORDINATOR,
    body: "Agreed with the reviewer's finding",
    kvLabels: { "arbitration.step": "agreement", "arbitration.party": "reviewer", "arbitration.about": "finding" },
    createdAt: new Date("2026-12-07T09:00:00Z"),
  }),
  comment({
    id: "bbbbbbbb-0000-4000-8000-000000000002",
    issueId: "i1",
    authorAgentId: COORDINATOR,
    body: "Agreed before the contract",
    createdAt: new Date("2026-12-07T10:00:00Z"),
  }),
  comment({
    id: "dddddddd-0000-4000-8000-000000000004",
    issueId: "i1",
    authorAgentId: null,
    authorUserId: "user-1",
    authorType: "user",
    body: "A person's comment",
    createdAt: new Date("2026-12-07T08:00:00Z"),
  }),
];

export const plainIssue = issue({ id: "p1", title: "Not a record", projectId: PROJECT });
