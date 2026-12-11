import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  issueComments,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("PATCH /api/issues/:id/comments/:commentId", () => {
  const pg = useEmbeddedPostgres("paperclip-issue-comment-labels-");

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(pg.db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use("/api", issueRoutes(pg.db, createStorageService(createLocalDiskStorageProvider("/tmp/paperclip-comment-labels-unused-storage"))));
    app.use(errorHandler);
    return app;
  }

  async function agentWithKey(companyId: string, ownerUserId: string, name: string) {
    const [agent] = await pg.db
      .insert(agents)
      .values({ companyId, name, role: "engineer", adapterType: "process", status: "idle" })
      .returning();
    const token = `pcp_test_${randomUUID()}`;
    await pg.db.insert(agentApiKeys).values({
      agentId: agent!.id,
      companyId,
      name: `${name}-key`,
      keyHash: createHash("sha256").update(token, "utf8").digest("hex"),
      responsibleUserId: ownerUserId,
    });
    return { id: agent!.id, token };
  }

  it("changes a posted comment's kvLabels for its author or a board user, and refuses any other agent", async () => {
    const db = pg.db;
    const ownerUserId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: ownerUserId,
      name: "Owner User",
      email: `${ownerUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const [company] = await db
      .insert(companies)
      .values({ name: "Comment Labels Co", issuePrefix: "LAB", defaultResponsibleUserId: ownerUserId })
      .returning();
    const companyId = company!.id;
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerUserId,
      membershipRole: "owner",
      status: "active",
    });
    const worker = await agentWithKey(companyId, ownerUserId, "worker-bot");
    const reviewer = await agentWithKey(companyId, ownerUserId, "reviewer-bot");
    const app = buildApp();

    const issueRes = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .set("x-test-user-id", ownerUserId)
      .send({ title: "Labelled comments", assigneeAgentId: worker.id, status: "todo" })
      .expect(201);
    const issueId = issueRes.body.id as string;
    const otherIssueRes = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .set("x-test-user-id", ownerUserId)
      .send({ title: "Another task", status: "todo" })
      .expect(201);
    const [workerComment, reviewerComment, deletedComment] = await db
      .insert(issueComments)
      .values([
        { companyId, issueId, authorAgentId: worker.id, body: "Worker step", kvLabels: { "arbitration.step": "verdict", stale: "x" } },
        { companyId, issueId, authorAgentId: reviewer.id, body: "Reviewer step" },
        { companyId, issueId, authorAgentId: worker.id, body: "", deletedAt: new Date() },
      ])
      .returning();
    const path = (commentId: string, onIssue = issueId) => `/api/issues/${onIssue}/comments/${commentId}`;

    const byAuthor = await request(app)
      .patch(path(workerComment!.id))
      .set("Authorization", `Bearer ${worker.token}`)
      .send({ kvLabels: { "arbitration.proposal": "2", stale: null } })
      .expect(200);
    expect(byAuthor.body.kvLabels).toEqual({ "arbitration.step": "verdict", "arbitration.proposal": "2" });
    expect(byAuthor.body.body).toBe("Worker step");

    const byBoard = await request(app)
      .patch(path(reviewerComment!.id))
      .set("x-test-user-id", ownerUserId)
      .send({ kvLabels: { "arbitration.step": "agreement", "arbitration.party": "reviewer" } })
      .expect(200);
    expect(byBoard.body.kvLabels).toEqual({ "arbitration.step": "agreement", "arbitration.party": "reviewer" });

    const byOtherAgent = await request(app)
      .patch(path(reviewerComment!.id))
      .set("Authorization", `Bearer ${worker.token}`)
      .send({ kvLabels: { "arbitration.party": "builder" } })
      .expect(403);
    expect(byOtherAgent.body.error).toBe("Only the comment's author or a board user can change its labels");
    await request(app)
      .patch(path(workerComment!.id))
      .set("Authorization", `Bearer ${reviewer.token}`)
      .send({ kvLabels: { "arbitration.party": "builder" } })
      .expect(403);

    await request(app)
      .patch(path(workerComment!.id))
      .set("x-test-user-id", ownerUserId)
      .send({ kvLabels: { "paperclip.owner": "x" } })
      .expect(400);
    await request(app)
      .patch(path(workerComment!.id))
      .set("x-test-user-id", ownerUserId)
      .send({ kvLabels: { "arbitration.step": "verdict" }, body: "Rewritten" })
      .expect(400);
    await request(app)
      .patch(path(workerComment!.id, otherIssueRes.body.id as string))
      .set("x-test-user-id", ownerUserId)
      .send({ kvLabels: { "arbitration.step": "verdict" } })
      .expect(404);
    await request(app)
      .patch(path(deletedComment!.id))
      .set("x-test-user-id", ownerUserId)
      .send({ kvLabels: { "arbitration.step": "verdict" } })
      .expect(409);

    const stored = await db
      .select({ id: issueComments.id, kvLabels: issueComments.kvLabels, body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(Object.fromEntries(stored.map((row) => [row.id, row.kvLabels]))).toEqual({
      [workerComment!.id]: { "arbitration.step": "verdict", "arbitration.proposal": "2" },
      [reviewerComment!.id]: { "arbitration.step": "agreement", "arbitration.party": "reviewer" },
      [deletedComment!.id]: {},
    });
    expect(stored.find((row) => row.id === workerComment!.id)?.body).toBe("Worker step");

    const activity = await db
      .select({ actorType: activityLog.actorType, entityId: activityLog.entityId, details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.comment_labels_updated"));
    expect(activity).toHaveLength(2);
    expect(activity.find((row) => row.actorType === "agent")).toMatchObject({
      entityId: issueId,
      details: {
        commentId: workerComment!.id,
        kvLabels: { "arbitration.proposal": { from: null, to: "2" }, stale: { from: "x", to: null } },
      },
    });
  });
});
