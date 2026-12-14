import { parsePath, TEMPLATE_ROOTS, valueAt, type PathStep, type TemplateRoot } from "./template.js";

/**
 * A webhook condition: the value at `path` (the same paths as templates: event, change, issue, pr, webhook) tested with
 * `operator`. A webhook posts an event only when every one of its conditions holds.
 *
 * - equals / not_equals: the value as text equals (or doesn't equal) `value`
 * - starts_with / contains: the value as text starts with (or contains) `value`
 * - includes: the value is a list and one of its items, as text, equals `value` (e.g. change.labelsAdded includes
 *   agent-approved)
 * - exists / not_exists: the value is present and not null (or is missing or null); `value` is ignored
 *
 * As text: a string as it is, a number or boolean as written, an object or array as JSON, missing or null as "".
 *
 * A value written `@<path>` (a path from one of the template roots, e.g. `@owner.userId`) compares with the value at that
 * path instead of fixed text: `issue.assigneeUserId equals @owner.userId` is "assigned to me" on a personal webhook.
 * When that path is missing or null, equals, starts_with, contains and includes don't hold and not_equals does. Any
 * other value starting with @ is plain text.
 */
export const CONDITION_OPERATORS = ["equals", "not_equals", "starts_with", "contains", "includes", "exists", "not_exists"] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export interface Condition {
  /** The path as written, for messages. */
  source: string;
  path: PathStep[];
  operator: ConditionOperator;
  value: string;
  /** Set when `value` is `@<path>`: the path whose value the condition compares with. */
  valuePath: PathStep[] | null;
}

/** The roots a condition reads: its path's, and its `@<path>` value's. */
export function conditionRoots(condition: Condition): TemplateRoot[] {
  const roots = [condition.path[0] as TemplateRoot];
  if (condition.valuePath) roots.push(condition.valuePath[0] as TemplateRoot);
  return roots;
}

/** A value naming a path: `@` and a template root (or `secrets`, which parsePath refuses with its own message). */
const VALUE_PATH = /^@([A-Za-z_][A-Za-z0-9_]*)(?=[.[]|$)/;

/** Parse one configured condition. Throws an Error naming the problem. */
export function parseCondition(raw: unknown, where: string): Condition {
  const item = (raw ?? {}) as Record<string, unknown>;
  const source = typeof item.path === "string" ? item.path.trim() : "";
  if (!source) throw new Error(`${where} needs a path`);
  const path = parsePath(source, `${where} path`);
  const operator = item.operator as ConditionOperator;
  if (!(CONDITION_OPERATORS as readonly string[]).includes(operator)) {
    throw new Error(`${where} operator must be one of ${CONDITION_OPERATORS.join(", ")}`);
  }
  const value = item.value === undefined || item.value === null ? "" : String(item.value);
  // An empty value is a real test for equals and not_equals (missing or null reads as ""), but not for the others.
  if ((operator === "starts_with" || operator === "contains" || operator === "includes") && value === "") {
    throw new Error(`${where} needs a value for ${operator}`);
  }
  const reference = operator === "exists" || operator === "not_exists" ? null : VALUE_PATH.exec(value.trim());
  const valuePath = reference && (reference[1] === "secrets" || (TEMPLATE_ROOTS as readonly string[]).includes(reference[1]!))
    ? parsePath(value.trim().slice(1), `${where} value`)
    : null;
  return { source, path, operator, value, valuePath };
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function holds(condition: Condition, context: Record<string, unknown>): boolean {
  const value = valueAt(context, condition.path);
  const present = value !== undefined && value !== null;
  const text = asText(value);
  if (condition.operator === "exists") return present;
  if (condition.operator === "not_exists") return !present;
  let expected = condition.value;
  if (condition.valuePath) {
    const referenced = valueAt(context, condition.valuePath);
    // A reference to nothing matches nothing: "assigned to me" never holds where there is no "me".
    if (referenced === undefined || referenced === null) return condition.operator === "not_equals";
    expected = asText(referenced);
  }
  switch (condition.operator) {
    case "equals": return text === expected;
    case "not_equals": return text !== expected;
    case "starts_with": return text.startsWith(expected);
    case "contains": return text.includes(expected);
    case "includes": return Array.isArray(value) && value.some((item) => asText(item) === expected);
  }
}

export function allHold(conditions: Condition[], context: Record<string, unknown>): boolean {
  return conditions.every((condition) => holds(condition, context));
}
