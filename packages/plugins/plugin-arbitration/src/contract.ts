export const ISSUE_LABEL = {
  kind: "arbitration.kind",
  state: "arbitration.state",
  proposal: "arbitration.proposal",
  option: "arbitration.option",
  category: "arbitration.category",
  flagged: "arbitration.flagged",
  subject: "arbitration.subject",
  subjectIssue: "arbitration.subject_issue",
  project: "arbitration.project",
  agreements: "arbitration.agreements",
} as const;

export const COMMENT_LABEL = {
  step: "arbitration.step",
  proposal: "arbitration.proposal",
  verdict: "arbitration.verdict",
  option: "arbitration.option",
  category: "arbitration.category",
  flagged: "arbitration.flagged",
  party: "arbitration.party",
  about: "arbitration.about",
} as const;

export const RECORD_KINDS = ["decision", "audit", "agreement"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export const DECISION_STATES = [
  "proposed",
  "decided",
  "rejected",
  "reserved",
  "exhausted",
  "developer",
  "answered",
  "overruled",
] as const;
export type DecisionState = (typeof DECISION_STATES)[number];

export const AUDIT_STATES = ["pending", "ruled"] as const;
export type AuditState = (typeof AUDIT_STATES)[number];

export const STEPS = [
  "proposal",
  "verdict",
  "progress",
  "developer",
  "answered",
  "overruled",
  "audit-verdict",
  "agreement",
] as const;
export type Step = (typeof STEPS)[number];

export const VERDICTS = ["decided", "rejected", "reserved", "exhausted"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const PARTIES = ["reviewer", "builder"] as const;
export type Party = (typeof PARTIES)[number];

export const ABOUTS = ["finding", "question", "escalation"] as const;
export type About = (typeof ABOUTS)[number];

export const AGREEMENT_ID_LENGTH = 8;

export function oneOf<T extends string>(values: readonly T[], value: string | undefined): T | null {
  return value !== undefined && (values as readonly string[]).includes(value) ? (value as T) : null;
}

export function listValue(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function positiveInt(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) return null;
  return Number(value);
}
