import { parsePath, valueAt, type PathStep, type TemplateRoot } from "./template.js";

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
 */
export const CONDITION_OPERATORS = ["equals", "not_equals", "starts_with", "contains", "includes", "exists", "not_exists"] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export interface Condition {
  /** The path as written, for messages. */
  source: string;
  path: PathStep[];
  operator: ConditionOperator;
  value: string;
}

export function conditionRoot(condition: Condition): TemplateRoot {
  return condition.path[0] as TemplateRoot;
}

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
  return { source, path, operator, value };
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
  switch (condition.operator) {
    case "equals": return text === condition.value;
    case "not_equals": return text !== condition.value;
    case "starts_with": return text.startsWith(condition.value);
    case "contains": return text.includes(condition.value);
    case "includes": return Array.isArray(value) && value.some((item) => asText(item) === condition.value);
    case "exists": return present;
    case "not_exists": return !present;
  }
}

export function allHold(conditions: Condition[], context: Record<string, unknown>): boolean {
  return conditions.every((condition) => holds(condition, context));
}
