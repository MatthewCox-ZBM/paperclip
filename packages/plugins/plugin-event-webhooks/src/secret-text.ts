/**
 * `{{ secrets.<key> }}` in a personal webhook's URL, header values, bearer token and signing secret: the key of one of
 * the company's personal secret slots, filled in at each send with the webhook owner's own value. A key is what the
 * host allows for a slot: letters, digits, `_`, `.` and `-`.
 *
 * No runtime imports: the My webhooks page's browser bundle includes this file.
 */

const SECRET_PLACEHOLDER = /\{\{\s*secrets\.([A-Za-z0-9_.-]+)\s*\}\}/g;
const ONLY_SECRET = /^\s*\{\{\s*secrets\.([A-Za-z0-9_.-]+)\s*\}\}\s*$/;

/** The slot keys a text names, each once, in order. */
export function secretKeysIn(text: string): string[] {
  return [...new Set([...text.matchAll(SECRET_PLACEHOLDER)].map((match) => match[1]!))];
}

/** The key when the whole text is one `{{ secrets.<key> }}`, else null. */
export function onlySecretKey(text: string): string | null {
  return ONLY_SECRET.exec(text)?.[1] ?? null;
}

/** A problem with a text's placeholders: any `{{ }}` that isn't `{{ secrets.<key> }}`, or null when there is none. */
export function secretTextProblem(text: string): string | null {
  const rest = text.replace(SECRET_PLACEHOLDER, "");
  return rest.includes("{{") || rest.includes("}}") ? "can hold only {{ secrets.<key> }} placeholders" : null;
}

/** The text with each `{{ secrets.<key> }}` replaced by `read(key)`; each key is read once. */
export async function fillSecrets(text: string, read: (key: string) => Promise<string>): Promise<string> {
  const values = new Map<string, string>();
  for (const key of secretKeysIn(text)) values.set(key, await read(key));
  return text.replace(SECRET_PLACEHOLDER, (_match, key: string) => values.get(key)!);
}
