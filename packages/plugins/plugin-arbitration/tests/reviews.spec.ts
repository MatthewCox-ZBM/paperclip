import { describe, expect, it } from "vitest";
import {
  REVIEW_FILTERS,
  groupReviews,
  matchesReviewFilter,
  parseReviewInput,
  recordKey,
  reviewStatus,
  sqlReviewStore,
  type DecisionReview,
} from "../src/reviews.js";
import { memoryDb } from "./memory-db.js";

function review(overrides: Partial<DecisionReview>): DecisionReview {
  return {
    id: "r1",
    companyId: "company-1",
    issueId: "d1",
    commentPrefix: null,
    recordKind: "decision",
    recordState: "decided",
    recordProposal: 1,
    recordOption: "A",
    verdict: "approved",
    note: null,
    reviewerUserId: "local-board",
    createdAt: "2026-12-08T22:00:00.000Z",
    ...overrides,
  };
}

const decided = { state: "decided" as const, proposal: 1, option: "A" };

describe("reviewStatus", () => {
  it("is unreviewed with no review", () => {
    expect(reviewStatus(decided, [])).toEqual({ state: "unreviewed", latest: null });
  });

  it("takes the newest review's verdict while the record is as it was reviewed", () => {
    const newest = review({ id: "r2", verdict: "flagged" });
    expect(reviewStatus(decided, [newest, review({})])).toEqual({ state: "flagged", latest: newest });
  });

  it("is changed when the record moved on after the review", () => {
    expect(reviewStatus({ state: "overruled", proposal: 1, option: "A" }, [review({})]).state).toBe("changed");
    expect(reviewStatus({ state: "decided", proposal: 2, option: "B" }, [review({})]).state).toBe("changed");
  });
});

describe("groupReviews", () => {
  it("groups by record, keeping each group newest first", () => {
    const groups = groupReviews([
      review({ id: "r3" }),
      review({ id: "r2", issueId: "i1", commentPrefix: "aaaaaaaa" }),
      review({ id: "r1" }),
    ]);
    expect(groups.get(recordKey("d1", null))?.map((entry) => entry.id)).toEqual(["r3", "r1"]);
    expect(groups.get(recordKey("i1", "aaaaaaaa"))?.map((entry) => entry.id)).toEqual(["r2"]);
  });
});

describe("parseReviewInput", () => {
  it("reads a verdict, an optional trimmed note and an agreement's comment", () => {
    expect(parseReviewInput({ issueId: " d1 ", verdict: "approved", note: "  looks right  " })).toEqual({
      issueId: "d1", commentPrefix: null, verdict: "approved", note: "looks right",
    });
    expect(parseReviewInput({ issueId: "i1", comment: "aaaaaaaa", verdict: "flagged", note: "   " })).toEqual({
      issueId: "i1", commentPrefix: "aaaaaaaa", verdict: "flagged", note: null,
    });
  });

  it("refuses a missing issue, an unknown verdict, a malformed comment id and an overlong note", () => {
    expect(() => parseReviewInput({ verdict: "approved" })).toThrow("issueId is required");
    expect(() => parseReviewInput({ issueId: "d1", verdict: "maybe" })).toThrow("verdict must be one of");
    expect(() => parseReviewInput({ issueId: "d1", verdict: "approved", comment: "abc" })).toThrow("first 8 characters");
    expect(() => parseReviewInput({ issueId: "d1", verdict: "approved", note: "x".repeat(4001) })).toThrow("at most 4000");
  });
});

describe("sqlReviewStore", () => {
  it("writes and reads reviews in the plugin namespace, storing no agreement as an empty comment prefix", async () => {
    const db = memoryDb("plugin_arbitration_test");
    const store = sqlReviewStore(db);
    await store.add(review({ id: "r1" }));
    await store.add(review({ id: "r2", issueId: "i1", commentPrefix: "aaaaaaaa", recordKind: "agreement", recordState: null, recordProposal: null, recordOption: null, createdAt: "2026-12-08T23:00:00.000Z" }));
    expect(db.reviews.map((row) => row.comment_prefix)).toEqual(["", "aaaaaaaa"]);
    expect((await store.listForCompany("company-1")).map((entry) => entry.id)).toEqual(["r2", "r1"]);
    expect(await store.listForRecord("company-1", "d1", null)).toEqual([review({ id: "r1" })]);
    expect((await store.listForRecord("company-1", "i1", "aaaaaaaa"))[0]).toMatchObject({ commentPrefix: "aaaaaaaa", recordKind: "agreement" });
    expect(await store.listForCompany("company-2")).toEqual([]);
    expect(db.statements.every((statement) => statement.includes("plugin_arbitration_test.decision_reviews"))).toBe(true);
  });
});

describe("the Review filter the page and latest share", () => {
  it("filters pending as not reviewed or changed", () => {
    expect(REVIEW_FILTERS).toEqual(["all", "pending", "approved", "flagged"]);
    expect(["unreviewed", "changed", "approved", "flagged"].filter((state) => matchesReviewFilter(state as never, "pending"))).toEqual(["unreviewed", "changed"]);
    expect(matchesReviewFilter("approved", "approved")).toBe(true);
    expect(matchesReviewFilter("flagged", "approved")).toBe(false);
    expect(matchesReviewFilter("changed", "all")).toBe(true);
  });
});
