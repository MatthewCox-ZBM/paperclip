import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companies, companyMemberships, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { canMemberReadIssue } from "../services/member-issue-access.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping member issue access tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("canMemberReadIssue", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("member-issue-access");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  /** A company with Alice and Bob; an open issue and Alice's private issue; Carol belongs to another company. */
  async function seed() {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    for (const id of [companyId, otherCompanyId]) {
      await db.insert(companies).values({ id, name: id, issuePrefix: `M${id.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    }
    for (const [company, userId] of [[companyId, "alice"], [companyId, "bob"], [otherCompanyId, "carol"]] as const) {
      await db.insert(companyMemberships).values({
        companyId: company, principalType: "user", principalId: userId, status: "active", membershipRole: "operator",
      });
    }
    const openIssueId = randomUUID();
    const privateIssueId = randomUUID();
    await db.insert(issues).values([
      { id: openIssueId, companyId, title: "Open", status: "todo", priority: "medium" },
      {
        id: privateIssueId, companyId, title: "Alice's private task", status: "todo", priority: "medium",
        visibility: "private", privacyRootIssueId: privateIssueId, responsibleUserId: "alice",
      },
    ]);
    return { companyId, otherCompanyId, openIssueId, privateIssueId };
  }

  it("lets a member read an open issue, and a private one only when it is theirs", async () => {
    const { companyId, openIssueId, privateIssueId } = await seed();
    const can = (issueId: string, userId: string) => canMemberReadIssue(db, { companyId, issueId, userId });

    expect(await can(openIssueId, "alice")).toBe(true);
    expect(await can(openIssueId, "bob")).toBe(true);
    expect(await can(privateIssueId, "alice")).toBe(true);
    expect(await can(privateIssueId, "bob")).toBe(false);
  });

  it("refuses a non-member, a member who left, an unknown issue and another company's issue", async () => {
    const { companyId, otherCompanyId, openIssueId } = await seed();

    expect(await canMemberReadIssue(db, { companyId, issueId: openIssueId, userId: "carol" })).toBe(false);
    expect(await canMemberReadIssue(db, { companyId, issueId: randomUUID(), userId: "alice" })).toBe(false);
    expect(await canMemberReadIssue(db, { companyId: otherCompanyId, issueId: openIssueId, userId: "carol" })).toBe(false);
    expect(await canMemberReadIssue(db, { companyId, issueId: openIssueId, userId: "" })).toBe(false);

    await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.principalId, "alice"));
    expect(await canMemberReadIssue(db, { companyId, issueId: openIssueId, userId: "alice" })).toBe(false);
  });
});
