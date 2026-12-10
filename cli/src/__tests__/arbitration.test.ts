import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import * as arbitrationPlugin from "@paperclipai/plugin-arbitration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANALYSIS_WAIT_LIMIT_MS,
  ARBITRATION_ACTION_KEYS,
  ARBITRATION_ANALYSES_CHANNEL,
  ARBITRATION_ANALYSIS_END_STATUSES,
  ARBITRATION_COMMENT_PREFIX_LENGTH,
  ARBITRATION_CONFIG_KEYS,
  ARBITRATION_DATA_KEYS,
  ARBITRATION_INSTRUCTIONS_MAX_CHARS,
  ARBITRATION_KIND_FILTERS,
  ARBITRATION_PLUGIN_ID,
  ARBITRATION_RESPONSE_MAX_LENGTH,
  ARBITRATION_REVIEW_FILTERS,
  ARBITRATION_STATES,
  ARBITRATION_VERDICTS,
  registerArbitrationCommands,
} from "../commands/client/arbitration.js";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_ISSUE_ID = "45454545-4545-4545-8545-454545454545";
const AGENT_ID = "66666666-6666-4666-8666-666666666666";
const BASE = "http://localhost:3100";
const PLUGIN = `${BASE}/api/plugins/paperclip.arbitration`;
const STREAM_URL = `${PLUGIN}/bridge/stream/analyses.${COMPANY_ID}?companyId=${COMPANY_ID}`;

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerArbitrationCommands(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await createProgram().parseAsync(
    [...args, "-C", COMPANY_ID, "--api-base", BASE, "--api-key", "board-token"],
    { from: "user" },
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

interface FetchCall {
  method: string;
  url: string;
  body: unknown;
}

/** A stubbed server: each handler answers one method and URL; the calls are kept in order. */
function stubServer(handlers: Record<string, (init: RequestInit | undefined) => Response | Promise<Response>>) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const handler = handlers[`${method} ${url}`];
    if (!handler) return jsonResponse({ error: `No stub for ${method} ${url}` }, 404);
    return handler(init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

/** The analysis stream as the server sends it: the `:ok` line first, then what the test pushes. */
function analysisStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  return {
    respond(init: RequestInit | undefined): Response {
      controller.enqueue(encoder.encode(":ok\n\n"));
      init?.signal?.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("The operation was aborted.", "AbortError"));
        } catch {
          // already closed
        }
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    send(event: Record<string, unknown>, eventType?: string): void {
      const head = eventType ? `event: ${eventType}\n` : "";
      controller.enqueue(encoder.encode(`${head}data: ${JSON.stringify(event)}\n\n`));
    },
  };
}

const record = {
  kind: "decision",
  issueId: ISSUE_ID,
  identifier: "HLA-1535",
  title: "Choose the retry policy",
  projectId: "77777777-7777-4777-8777-777777777777",
  state: "decided",
  proposal: 3,
  option: "A",
  commentPrefix: null,
  at: "2026-12-09T06:10:00.000Z",
  review: { state: "unreviewed", latest: null },
};

function analysis(overrides: Record<string, unknown> = {}) {
  return {
    id: "an-1",
    status: "done",
    agentId: AGENT_ID,
    runId: "run-1",
    commentId: "comment-analysis",
    error: null,
    createdAt: "2026-12-09T06:00:00.000Z",
    finishedAt: "2026-12-09T06:10:00.000Z",
    ...overrides,
  };
}

function exchange(analyses: Array<Record<string, unknown>>) {
  return {
    record,
    projectName: "HL7",
    entries: [
      { id: "comment-1", body: "Proposal 3" },
      { id: "comment-analysis", body: "**Decision analysis** of decided, Option A, run run-1.\n\nThe decision holds." },
    ],
    analysis: { analyses, running: analyses.find((entry) => entry.status === "running") ?? null },
  };
}

function lookups(): Record<string, () => Response> {
  return {
    [`GET ${BASE}/api/issues/HLA-1535`]: () => jsonResponse({ id: ISSUE_ID, companyId: COMPANY_ID, identifier: "HLA-1535" }),
    [`GET ${BASE}/api/companies/${COMPANY_ID}`]: () => jsonResponse({ id: COMPANY_ID, issuePrefix: "HLA" }),
    [`GET ${BASE}/api/heartbeat-runs/run-1`]: () => jsonResponse({ id: "run-1", agentId: AGENT_ID }),
  };
}

let stdout: string[];
let stderr: string[];

describe("arbitration commands", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.PAPERCLIP_API_KEY;
    delete process.env.PAPERCLIP_API_URL;
    delete process.env.PAPERCLIP_COMPANY_ID;
    stdout = [];
    stderr = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      stdout.push(parts.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      stderr.push(parts.map(String).join(" "));
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("names the plugin's own keys, filters, verdicts, limits and stream channel", () => {
    expect(ARBITRATION_PLUGIN_ID).toBe(arbitrationPlugin.PLUGIN_ID);
    expect(ARBITRATION_DATA_KEYS).toEqual({
      latest: arbitrationPlugin.DATA_KEYS.latest,
      exchange: arbitrationPlugin.DATA_KEYS.exchange,
      instructions: arbitrationPlugin.DATA_KEYS.instructions,
    });
    expect(ARBITRATION_CONFIG_KEYS.analystInstructions).toBe(arbitrationPlugin.CONFIG_KEYS.analystInstructions);
    expect(ARBITRATION_INSTRUCTIONS_MAX_CHARS).toBe(arbitrationPlugin.ANALYST_INSTRUCTIONS_MAX_CHARS);
    expect(ARBITRATION_ACTION_KEYS).toEqual({ review: arbitrationPlugin.ACTION_KEYS.review, analyze: arbitrationPlugin.ACTION_KEYS.analyze });
    expect(`${ARBITRATION_ANALYSES_CHANNEL}.${COMPANY_ID}`).toBe(arbitrationPlugin.analysisStreamChannel(COMPANY_ID));
    expect(ARBITRATION_KIND_FILTERS).toEqual(arbitrationPlugin.KIND_FILTERS);
    expect(ARBITRATION_REVIEW_FILTERS).toEqual(arbitrationPlugin.REVIEW_FILTERS);
    expect(ARBITRATION_STATES).toEqual(arbitrationPlugin.RECORD_STATES);
    expect(Object.values(ARBITRATION_VERDICTS)).toEqual(arbitrationPlugin.REVIEW_VERDICTS);
    expect(ARBITRATION_ANALYSIS_END_STATUSES).toEqual(arbitrationPlugin.ANALYSIS_STATUSES.filter((status) => status !== "running"));
    expect(ARBITRATION_RESPONSE_MAX_LENGTH).toBe(arbitrationPlugin.REVIEW_NOTE_MAX_LENGTH);
    expect(ARBITRATION_COMMENT_PREFIX_LENGTH).toBe(arbitrationPlugin.AGREEMENT_ID_LENGTH);
    expect(ANALYSIS_WAIT_LIMIT_MS).toBe(arbitrationPlugin.ANALYSIS_STALE_AFTER_MS);
  });

  describe("latest", () => {
    it("asks the plugin's latest data key for the company with the filters given, and prints the record and its page", async () => {
      const calls = stubServer({
        ...lookups(),
        [`POST ${PLUGIN}/data/latest`]: () => jsonResponse({ data: { matches: 2, record, exchange: exchange([analysis()]) } }),
      });

      await run(["arbitration", "latest", "--state", "decided", "--review", "pending", "--kind", "decision", "--project", "none"]);

      expect(calls[0]).toEqual({
        method: "POST",
        url: `${PLUGIN}/data/latest`,
        body: { companyId: COMPANY_ID, params: { state: "decided", kind: "decision", review: "pending", project: "none" } },
      });
      const printed = stdout.join("\n");
      expect(printed).toContain("HLA-1535  decision  decided, proposal 3, Option A");
      expect(printed).toContain("Choose the retry policy");
      expect(printed).toContain("Project:   HL7");
      expect(printed).toContain("Review:    Not reviewed");
      expect(printed).toContain("Time:      2026-12-09 06:10 UTC");
      expect(printed).toContain("Analysis:  done at 2026-12-09 06:10 UTC");
      expect(printed).toContain(`Page:      ${BASE}/HLA/arbitration/${ISSUE_ID}`);
      expect(printed).toContain("Matches:   2");
    });

    it("sends no filter when none is given, and shows a running or failed analysis", async () => {
      const calls = stubServer({
        ...lookups(),
        [`POST ${PLUGIN}/data/latest`]: () =>
          jsonResponse({ data: { matches: 1, record, exchange: exchange([analysis({ status: "failed", error: "The analyst's run ended without a reply." })]) } }),
      });

      await run(["arbitration", "latest"]);

      expect(calls[0].body).toEqual({ companyId: COMPANY_ID, params: {} });
      expect(stdout.join("\n")).toContain("Analysis:  failed at 2026-12-09 06:10 UTC: The analyst's run ended without a reply.");
    });

    it("prints the plugin's whole view with --json", async () => {
      const view = { matches: 1, record, exchange: exchange([]) };
      stubServer({ [`POST ${PLUGIN}/data/latest`]: () => jsonResponse({ data: view }) });

      await run(["arbitration", "latest", "--json"]);

      expect(JSON.parse(stdout.join("\n"))).toEqual(view);
    });

    it("exits 1 when no record matches, naming the filters", async () => {
      stubServer({ [`POST ${PLUGIN}/data/latest`]: () => jsonResponse({ data: { matches: 0, record: null, exchange: null } }) });

      await expect(run(["arbitration", "latest", "--state", "ruled"])).rejects.toThrow("exit:1");

      expect(stderr.join("\n")).toContain("No Arbitration record matches (state ruled).");
    });

    it("refuses an unknown state or filter value with the accepted values, exit 2, before any request", async () => {
      const calls = stubServer({});

      await expect(run(["arbitration", "latest", "--state", "closed"])).rejects.toThrow("exit:2");
      await expect(run(["arbitration", "latest", "--review", "maybe"])).rejects.toThrow("exit:2");
      await expect(run(["arbitration", "latest", "--kind", "ruling"])).rejects.toThrow("exit:2");

      expect(calls).toEqual([]);
      expect(stderr[0]).toBe(`--state must be one of: ${arbitrationPlugin.RECORD_STATES.join(", ")}`);
      expect(stderr[1]).toBe("--review must be one of: all, pending, approved, flagged");
      expect(stderr[2]).toBe("--kind must be one of: all, decision, audit, agreement");
    });
  });

  describe("resolve", () => {
    it("reads an identifier's issue id through the issue API and records the review with the plugin's review action", async () => {
      const calls = stubServer({
        ...lookups(),
        [`POST ${PLUGIN}/actions/review`]: () =>
          jsonResponse({
            data: {
              review: { verdict: "flagged", note: "Option B was cheaper.", createdAt: "2026-12-09T07:00:00.000Z", recordState: "decided", recordProposal: 3, recordOption: "A" },
              status: { state: "flagged", latest: { verdict: "flagged", note: "Option B was cheaper.", createdAt: "2026-12-09T07:00:00.000Z" } },
            },
          }),
      });

      await run(["arbitration", "resolve", "HLA-1535", "--flag", "--response", "Option B was cheaper."]);

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ["GET", `${BASE}/api/issues/HLA-1535`],
        ["POST", `${PLUGIN}/actions/review`],
      ]);
      expect(calls[1].body).toEqual({ companyId: COMPANY_ID, params: { issueId: ISSUE_ID, verdict: "flagged", note: "Option B was cheaper." } });
      const printed = stdout.join("\n");
      expect(printed).toContain("Recorded your review of HLA-1535 (decided, proposal 3, Option A): Flagged as incorrect.");
      expect(printed).toContain("Response: Option B was cheaper.");
      expect(printed).toContain("Review status: Flagged (reviewed 2026-12-09 07:00 UTC)");
    });

    it("takes an issue id as is, and names an agreement by its comment prefix", async () => {
      const calls = stubServer({
        [`POST ${PLUGIN}/actions/review`]: () =>
          jsonResponse({ data: { review: { verdict: "approved", note: null, createdAt: null, recordState: null, recordProposal: null, recordOption: null }, status: { state: "approved", latest: null } } }),
      });

      await run(["arbitration", "resolve", ISSUE_ID, "--approve", "--comment", "abcdef12"]);

      expect(calls).toHaveLength(1);
      expect(calls[0].body).toEqual({ companyId: COMPANY_ID, params: { issueId: ISSUE_ID, verdict: "approved", note: null, comment: "abcdef12" } });
    });

    it("refuses without exactly one of --approve and --flag, a long response, or a comment prefix of the wrong length", async () => {
      const calls = stubServer({});

      await expect(run(["arbitration", "resolve", "HLA-1535"])).rejects.toThrow("exit:2");
      await expect(run(["arbitration", "resolve", "HLA-1535", "--approve", "--flag"])).rejects.toThrow("exit:2");
      await expect(run(["arbitration", "resolve", "HLA-1535", "--approve", "--response", "x".repeat(ARBITRATION_RESPONSE_MAX_LENGTH + 1)])).rejects.toThrow("exit:2");
      await expect(run(["arbitration", "resolve", "HLA-1535", "--approve", "--comment", "abc"])).rejects.toThrow("exit:2");

      expect(calls).toEqual([]);
      expect(stderr.slice(0, 2)).toEqual(["Pass exactly one of --approve or --flag.", "Pass exactly one of --approve or --flag."]);
    });

    it("exits 1 with the plugin's refusal", async () => {
      stubServer({
        ...lookups(),
        [`POST ${PLUGIN}/actions/review`]: () => jsonResponse({ code: "WORKER_ERROR", message: "Only a board user can review a decision" }, 502),
      });

      await expect(run(["arbitration", "resolve", "HLA-1535", "--approve"])).rejects.toThrow("exit:1");

      expect(stderr.join("\n")).toContain("Only a board user can review a decision");
    });
  });

  describe("analyze", () => {
    it("starts an analysis with the plugin's analyze action and prints the analyst's run", async () => {
      const calls = stubServer({
        ...lookups(),
        [`POST ${PLUGIN}/actions/analyze`]: () => jsonResponse({ data: { analysisId: "an-1", runId: "run-1" } }),
      });

      await run(["arbitration", "analyze", "HLA-1535", "--confirm-open"]);

      expect(calls[1]).toEqual({ method: "POST", url: `${PLUGIN}/actions/analyze`, body: { companyId: COMPANY_ID, params: { issueId: ISSUE_ID, confirmOpen: true } } });
      expect(stdout.join("\n")).toBe(`The analysis of HLA-1535 started.\nThe analyst's run: ${BASE}/HLA/agents/${AGENT_ID}/runs/run-1`);
    });

    it("with --wait, listens before it starts and prints its own analysis, ignoring other decisions, questions and ended conversations", async () => {
      const stream = analysisStream();
      const calls = stubServer({
        ...lookups(),
        [`GET ${STREAM_URL}`]: (init) => stream.respond(init),
        [`POST ${PLUGIN}/actions/analyze`]: () => {
          stream.send({ issueId: ISSUE_ID, analysisId: "an-1", status: "running", origin: "click" });
          return jsonResponse({ data: { analysisId: "an-1", runId: "run-1" } });
        },
        [`POST ${PLUGIN}/data/exchange`]: () => jsonResponse({ data: exchange([analysis()]) }),
      });

      const command = run(["arbitration", "analyze", "HLA-1535", "--wait"]);
      await vi.waitFor(() => expect(stderr.join("")).toContain("The analyst's run:"));
      stream.send({ channel: `analyses.${COMPANY_ID}` }, "open");
      stream.send({ issueId: OTHER_ISSUE_ID, analysisId: "an-1", status: "done", origin: "click" });
      stream.send({ issueId: ISSUE_ID, analysisId: "an-1", status: "done", origin: "click", questionId: "q-1" });
      stream.send({ issueId: ISSUE_ID, analysisId: "an-1", status: "done", origin: "click", conversationEnded: true });
      stream.send({ issueId: ISSUE_ID, analysisId: "an-0", status: "done", origin: "automatic" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.some((call) => call.url === `${PLUGIN}/data/exchange`)).toBe(false);
      stream.send({ issueId: ISSUE_ID, analysisId: "an-1", status: "done", origin: "click" });
      await command;

      const order = calls.map((call) => `${call.method} ${call.url}`);
      expect(order.indexOf(`GET ${STREAM_URL}`)).toBeLessThan(order.indexOf(`POST ${PLUGIN}/actions/analyze`));
      expect(calls.find((call) => call.url === `${PLUGIN}/data/exchange`)?.body).toEqual({ companyId: COMPANY_ID, params: { issueId: ISSUE_ID } });
      expect(stdout.join("\n")).toBe("**Decision analysis** of decided, Option A, run run-1.\n\nThe decision holds.");
    });

    it("with --wait, exits 1 with the failure when the analysis fails", async () => {
      const stream = analysisStream();
      stubServer({
        ...lookups(),
        [`GET ${STREAM_URL}`]: (init) => stream.respond(init),
        [`POST ${PLUGIN}/actions/analyze`]: () => {
          stream.send({ issueId: ISSUE_ID, analysisId: "an-1", status: "failed", origin: "click" });
          return jsonResponse({ data: { analysisId: "an-1", runId: "run-1" } });
        },
        [`POST ${PLUGIN}/data/exchange`]: () =>
          jsonResponse({ data: exchange([analysis({ status: "failed", commentId: null, error: "The analyst's run ended without a reply: timed out." })]) }),
      });

      await expect(run(["arbitration", "analyze", "HLA-1535", "--wait"])).rejects.toThrow("exit:1");

      expect(stderr.join("\n")).toContain("The analysis failed: The analyst's run ended without a reply: timed out.");
    });

    it("with --wait, exits 1 without listening further when the plugin refuses the analysis", async () => {
      const stream = analysisStream();
      stubServer({
        ...lookups(),
        [`GET ${STREAM_URL}`]: (init) => stream.respond(init),
        [`POST ${PLUGIN}/actions/analyze`]: () => jsonResponse({ code: "WORKER_ERROR", message: "An analysis of this decision is running." }, 502),
      });

      await expect(run(["arbitration", "analyze", "HLA-1535", "--wait"])).rejects.toThrow("exit:1");

      expect(stderr.join("\n")).toContain("An analysis of this decision is running.");
    });

    it("with --wait, stops after 32 minutes with exit code 3", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stream = analysisStream();
      stubServer({
        ...lookups(),
        [`GET ${STREAM_URL}`]: (init) => stream.respond(init),
        [`POST ${PLUGIN}/actions/analyze`]: () => jsonResponse({ data: { analysisId: "an-1", runId: "run-1" } }),
      });

      const command = run(["arbitration", "analyze", "HLA-1535", "--wait"]);
      const outcome = command.then(() => "ended", (error: Error) => error.message);
      await vi.waitFor(() => expect(stderr.join("")).toContain("The analyst's run:"));
      await vi.advanceTimersByTimeAsync(ANALYSIS_WAIT_LIMIT_MS - 1000);
      expect(stderr.join("")).not.toContain("Stopped waiting");
      await vi.advanceTimersByTimeAsync(1000);

      expect(await outcome).toBe("exit:3");
      expect(stderr.join("\n")).toContain("Stopped waiting after 32 minutes. The analysis may still finish; `paperclipai arbitration latest` shows it.");
    });
  });
  describe("instructions", () => {
    const SETTINGS_URL = `${PLUGIN}/config?companyId=${COMPANY_ID}`;
    const ANALYST_FILE_URL = `${BASE}/api/agents/${AGENT_ID}/instructions-bundle/file?path=AGENTS.md`;
    const VARIANT = "# Arbitration Analyst, variant D\n\nRead the message's exchange.\n";
    const SHIPPED = "# Arbitration Analyst\n\nThe shipped instructions.\n";
    const analyst = { id: AGENT_ID, name: "Arbitration Analyst", status: "idle" };
    let tempDir: string;

    function view(source: "saved" | "shipped", instructions: string, withAnalyst = true) {
      return { data: { source, instructions, entryFile: "AGENTS.md", maxChars: 100_000, analyst: withAnalyst ? analyst : null } };
    }

    async function instructionsFile(text: string): Promise<string> {
      const file = path.join(tempDir, "AGENTS.md");
      await writeFile(file, text, "utf8");
      return file;
    }

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(tmpdir(), "paperclip-cli-arbitration-"));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("show prints the instructions the plugin writes, and on standard error their source and whether the analyst's file matches", async () => {
      const written: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      });
      const calls = stubServer({
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("saved", VARIANT)),
        [`GET ${ANALYST_FILE_URL}`]: () => jsonResponse({ path: "AGENTS.md", content: VARIANT }),
      });

      await run(["arbitration", "instructions", "show"]);

      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([`POST ${PLUGIN}/data/instructions`, `GET ${ANALYST_FILE_URL}`]);
      expect(calls[0]?.body).toEqual({ companyId: COMPANY_ID, params: {} });
      expect(written.join("")).toBe(VARIANT);
      expect(stderr.join("\n")).toContain(`Source:  the Arbitration settings' Analyst instructions (${VARIANT.length} characters)`);
      expect(stderr.join("\n")).toContain(`Analyst: Arbitration Analyst (${AGENT_ID}); its AGENTS.md matches`);
    });

    it("show says when the analyst's file differs and when there is no analyst yet", async () => {
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      stubServer({
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("shipped", SHIPPED)),
        [`GET ${ANALYST_FILE_URL}`]: () => jsonResponse({ path: "AGENTS.md", content: "# Edited on the agent page\n" }),
      });
      await run(["arbitration", "instructions", "show"]);
      expect(stderr.join("\n")).toContain("the settings hold none");
      expect(stderr.join("\n")).toContain("its AGENTS.md differs");

      stderr.length = 0;
      const calls = stubServer({ [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("shipped", SHIPPED, false)) });
      await run(["arbitration", "instructions", "show"]);
      expect(calls).toHaveLength(1);
      expect(stderr.join("\n")).toContain("Analyst: not created yet");
    });

    it("set saves the file's text in the plugin's settings with the other settings kept, then checks the analyst's file", async () => {
      const file = await instructionsFile(VARIANT);
      const calls = stubServer({
        [`GET ${SETTINGS_URL}`]: () => jsonResponse({ configJson: { analysisEnabled: true, automaticAnalysis: true, analystInstructions: "old" } }),
        [`POST ${PLUGIN}/config`]: () => jsonResponse({ companyId: COMPANY_ID }),
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("saved", VARIANT)),
        [`GET ${ANALYST_FILE_URL}`]: () => jsonResponse({ path: "AGENTS.md", content: VARIANT }),
      });

      await run(["arbitration", "instructions", "set", file]);

      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        `GET ${SETTINGS_URL}`,
        `POST ${PLUGIN}/config`,
        `POST ${PLUGIN}/data/instructions`,
        `GET ${ANALYST_FILE_URL}`,
      ]);
      expect(calls[1]?.body).toEqual({
        companyId: COMPANY_ID,
        configJson: { analysisEnabled: true, automaticAnalysis: true, analystInstructions: VARIANT },
      });
      expect(stdout.join("\n")).toContain(`Saved ${VARIANT.length} characters as the analyst's instructions in the Arbitration settings.`);
      expect(stdout.join("\n")).toContain("its AGENTS.md matches");
    });

    it("set creates the company's settings when none are saved", async () => {
      const file = await instructionsFile(VARIANT);
      const calls = stubServer({
        [`GET ${SETTINGS_URL}`]: () => jsonResponse(null),
        [`POST ${PLUGIN}/config`]: () => jsonResponse({ companyId: COMPANY_ID }),
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("saved", VARIANT, false)),
      });

      await run(["arbitration", "instructions", "set", file]);

      expect(calls[1]?.body).toEqual({ companyId: COMPANY_ID, configJson: { analystInstructions: VARIANT } });
      expect(stdout.join("\n")).toContain("in new Arbitration settings for this company");
      expect(stdout.join("\n")).toContain("Analyst: not created yet");
    });

    it("set exits 1 when the analyst's file doesn't hold the saved text, or the plugin reports other instructions", async () => {
      const file = await instructionsFile(VARIANT);
      stubServer({
        [`GET ${SETTINGS_URL}`]: () => jsonResponse({ configJson: { analysisEnabled: true } }),
        [`POST ${PLUGIN}/config`]: () => jsonResponse({ companyId: COMPANY_ID }),
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("saved", VARIANT)),
        [`GET ${ANALYST_FILE_URL}`]: () => jsonResponse({ path: "AGENTS.md", content: SHIPPED }),
      });
      await expect(run(["arbitration", "instructions", "set", file])).rejects.toThrow("exit:1");
      expect(stderr.join("\n")).toContain("its AGENTS.md differs");

      stderr.length = 0;
      stubServer({
        [`GET ${SETTINGS_URL}`]: () => jsonResponse({ configJson: { analysisEnabled: true } }),
        [`POST ${PLUGIN}/config`]: () => jsonResponse({ companyId: COMPANY_ID }),
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("shipped", SHIPPED, false)),
      });
      await expect(run(["arbitration", "instructions", "set", file])).rejects.toThrow("exit:1");
      expect(stderr.join("\n")).toContain("it didn't take the saved settings");
    });

    it("set refuses an empty file, a missing file and text over the settings' limit with exit code 2, sending nothing", async () => {
      const calls = stubServer({});
      await expect(run(["arbitration", "instructions", "set", await instructionsFile(" \n")])).rejects.toThrow("exit:2");
      expect(stderr.join("\n")).toContain("paperclipai arbitration instructions reset");
      await expect(run(["arbitration", "instructions", "set", path.join(tempDir, "missing.md")])).rejects.toThrow("exit:2");
      await expect(run(["arbitration", "instructions", "set", await instructionsFile("x".repeat(ARBITRATION_INSTRUCTIONS_MAX_CHARS + 1))])).rejects.toThrow("exit:2");
      expect(stderr.join("\n")).toContain(`at most ${ARBITRATION_INSTRUCTIONS_MAX_CHARS}`);
      expect(calls).toEqual([]);
    });

    it("reset empties the saved instructions with the other settings kept, and saves nothing when none are saved", async () => {
      const calls = stubServer({
        [`GET ${SETTINGS_URL}`]: () => jsonResponse({ configJson: { analysisEnabled: true, analystInstructions: VARIANT } }),
        [`POST ${PLUGIN}/config`]: () => jsonResponse({ companyId: COMPANY_ID }),
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("shipped", SHIPPED)),
        [`GET ${ANALYST_FILE_URL}`]: () => jsonResponse({ path: "AGENTS.md", content: SHIPPED }),
      });
      await run(["arbitration", "instructions", "reset"]);
      expect(calls[1]?.body).toEqual({ companyId: COMPANY_ID, configJson: { analysisEnabled: true, analystInstructions: "" } });
      expect(stdout.join("\n")).toContain("Emptied the analyst's instructions");

      stdout.length = 0;
      const unchanged = stubServer({
        [`GET ${SETTINGS_URL}`]: () => jsonResponse({ configJson: { analysisEnabled: true } }),
        [`POST ${PLUGIN}/data/instructions`]: () => jsonResponse(view("shipped", SHIPPED, false)),
      });
      await run(["arbitration", "instructions", "reset"]);
      expect(unchanged.map((call) => call.method)).toEqual(["GET", "POST"]);
      expect(unchanged[1]?.url).toBe(`${PLUGIN}/data/instructions`);
      expect(stdout.join("\n")).toContain("so nothing was saved");
    });
  });
});
