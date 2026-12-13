/**
 * Body templates: JSON whose string values may hold `{{ path }}` placeholders.
 *
 * - A string that is exactly one placeholder becomes the value at its path, keeping the value's type (object, array,
 *   number, boolean or null), so `"issue": "{{ issue }}"` puts the whole issue object in the body.
 * - A placeholder inside other text is replaced by the value as text: a string as is, a number or boolean as written,
 *   an object or array as JSON, and null or a missing value as the empty string.
 * - `{{ path ?? <JSON literal> }}` gives a fallback for a missing or null value, e.g. `{{ pr.url ?? "none" }}` or
 *   `{{ event.payload.count ?? 0 }}`.
 * - A path starts at one of TEMPLATE_ROOTS and continues with `.name` and `[index]` steps.
 * - `secrets.*` is refused: a failed delivery's body is kept as rendered for its retries, so a secret in it would be
 *   stored as plain text. A personal webhook names its secrets in its URL, headers, bearer token and signing secret.
 *
 * The template is parsed as JSON once and filled in as a tree, never as text, so every rendered body is valid JSON
 * and no value needs escaping. Placeholders belong in values only: an object key is copied as written.
 */

/** `owner` is the person a personal webhook belongs to (`owner.userId`), and null for a company webhook. */
export const TEMPLATE_ROOTS = ["event", "change", "issue", "pr", "webhook", "owner"] as const;
export type TemplateRoot = (typeof TEMPLATE_ROOTS)[number];

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export type PathStep = string | number;

export interface Placeholder {
  /** The text between the braces, as written. */
  source: string;
  path: PathStep[];
  hasFallback: boolean;
  fallback: unknown;
}

export interface CompiledTemplate {
  /** The parsed JSON tree. */
  tree: unknown;
  /** Every placeholder in the template, in document order. */
  placeholders: Placeholder[];
  /** The roots the template reads, so a caller can skip looking up what no placeholder uses. */
  roots: Set<TemplateRoot>;
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{([^{}]*)\}\}$/;
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*$/;
const STEP = /\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g;

/**
 * Parse a path such as `event.payload.changes.status.to` or `event.payload.labels[0]` into its steps. Templates and
 * webhook conditions share it. `where` names the path in an error.
 */
export function parsePath(pathText: string, where = `"${pathText}"`): PathStep[] {
  const text = pathText.trim();
  // Checked before the path syntax: a slot key may hold "-", which isn't a path step.
  if (/^secrets(?![A-Za-z0-9_])/.test(text)) {
    throw new TemplateError(
      `${where}: secrets can't be used here. A secret goes only in a personal webhook's URL, headers, bearer token or ` +
      "signing secret, never in its body or conditions: a failed delivery's body is stored as plain text for its retries.",
    );
  }
  if (!PATH.test(text)) {
    throw new TemplateError(`${where}: "${text}" isn't a path such as event.payload.issueId or pr.url`);
  }
  const root = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text)![0];
  if (!(TEMPLATE_ROOTS as readonly string[]).includes(root)) {
    throw new TemplateError(`${where}: a path starts with ${TEMPLATE_ROOTS.join(", ")}, not "${root}"`);
  }
  const path: PathStep[] = [root];
  for (const match of text.slice(root.length).matchAll(STEP)) {
    path.push(match[1] !== undefined ? match[1] : Number(match[2]));
  }
  return path;
}

/** Parse the inside of one `{{ ... }}`: a path, optionally followed by `?? <JSON literal>`. */
export function parsePlaceholder(source: string): Placeholder {
  const text = source.trim();
  const split = text.indexOf("??");
  const path = parsePath(split === -1 ? text : text.slice(0, split), `"{{${source}}}"`);
  if (split === -1) return { source, path, hasFallback: false, fallback: undefined };
  const literal = text.slice(split + 2).trim();
  try {
    return { source, path, hasFallback: true, fallback: JSON.parse(literal) };
  } catch {
    throw new TemplateError(`"{{${source}}}": the fallback after ?? must be a JSON value, such as "text", 0, true or null`);
  }
}

/** Parse a template and every placeholder in it. Throws TemplateError naming the first problem. */
export function compileTemplate(text: string): CompiledTemplate {
  let tree: unknown;
  try {
    tree = JSON.parse(text);
  } catch (error) {
    throw new TemplateError(`the template isn't valid JSON: ${(error as Error).message}`);
  }
  const placeholders: Placeholder[] = [];
  const visit = (node: unknown, where: string): void => {
    if (typeof node === "string") {
      for (const match of node.matchAll(PLACEHOLDER)) placeholders.push(parsePlaceholder(match[1]!));
    } else if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${where}[${index}]`));
    } else if (node !== null && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key.includes("{{")) throw new TemplateError(`the key "${key}" at ${where || "the top"} holds a placeholder; placeholders belong in values only`);
        visit(value, where ? `${where}.${key}` : key);
      }
    }
  };
  visit(tree, "");
  return { tree, placeholders, roots: new Set(placeholders.map((p) => p.path[0] as TemplateRoot)) };
}

/** The value at a path, or undefined when any step is missing. */
export function valueAt(context: Record<string, unknown>, path: PathStep[]): unknown {
  let current: unknown = context;
  for (const step of path) {
    if (current === null || current === undefined) return undefined;
    if (typeof step === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[step];
    } else {
      if (typeof current !== "object" || Array.isArray(current)) return undefined;
      current = (current as Record<string, unknown>)[step];
    }
  }
  return current;
}

function resolve(placeholder: Placeholder, context: Record<string, unknown>): unknown {
  const value = valueAt(context, placeholder.path);
  if ((value === undefined || value === null) && placeholder.hasFallback) return placeholder.fallback;
  return value === undefined ? null : value;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** Fill a compiled template from a context of roots (event, change, issue, pr, webhook, owner). */
export function renderTemplate(template: CompiledTemplate, context: Record<string, unknown>): unknown {
  const render = (node: unknown): unknown => {
    if (typeof node === "string") {
      const whole = WHOLE_PLACEHOLDER.exec(node);
      if (whole) return resolve(parsePlaceholder(whole[1]!), context);
      return node.replace(PLACEHOLDER, (_match, inner: string) => asText(resolve(parsePlaceholder(inner), context)));
    }
    if (Array.isArray(node)) return node.map(render);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, render(value)]));
    }
    return node;
  };
  return render(template.tree);
}
