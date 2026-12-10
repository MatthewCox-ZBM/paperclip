import { readFileSync } from "node:fs";
import { CONFIG_KEYS } from "./constants.js";

/** The analyst's instructions this plugin version ships: `agents/analyst/AGENTS.md`. */
export const SHIPPED_ANALYST_INSTRUCTIONS = readFileSync(new URL("../agents/analyst/AGENTS.md", import.meta.url), "utf8");

/** The instructions a company's saved settings hold, or null when the box is empty or not saved. */
export function savedAnalystInstructions(config: Record<string, unknown>): string | null {
  const saved = config[CONFIG_KEYS.analystInstructions];
  return typeof saved === "string" && saved.trim().length > 0 ? saved : null;
}
