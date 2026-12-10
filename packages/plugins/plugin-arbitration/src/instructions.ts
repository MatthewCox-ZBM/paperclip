import { readFileSync } from "node:fs";
import { CONFIG_KEYS } from "./constants.js";

/** The analyst's instructions this plugin version ships: `agents/analyst/AGENTS.md`. */
export const SHIPPED_ANALYST_INSTRUCTIONS = readFileSync(new URL("../agents/analyst/AGENTS.md", import.meta.url), "utf8");

/** The longest instructions the settings form accepts. */
export const ANALYST_INSTRUCTIONS_MAX_CHARS = 100_000;

/** The instructions a company's saved settings give the analyst: the saved text, or the shipped instructions when it is empty or not saved. */
export function analystInstructions(config: Record<string, unknown>): string {
  const saved = config[CONFIG_KEYS.analystInstructions];
  return typeof saved === "string" && saved.trim().length > 0 ? saved : SHIPPED_ANALYST_INSTRUCTIONS;
}
