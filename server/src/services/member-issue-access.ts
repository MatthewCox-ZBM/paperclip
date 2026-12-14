/**
 * Whether a company member can read an issue, decided as if that member
 * opened it in a signed-in session. Plugins ask it (`issues.canUserRead`)
 * before telling a person about an issue, so a personal notification never
 * reveals a task the person can't see.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, instanceUserRoles, issues } from "@paperclipai/db";
import { authorizationService, type AuthorizationActor } from "./authorization.js";

export async function canMemberReadIssue(
  db: Db,
  input: { companyId: string; issueId: string; userId: string },
): Promise<boolean> {
  const userId = typeof input.userId === "string" ? input.userId.trim() : "";
  if (!userId || !input.issueId) return false;
  const [issue, memberships, adminRole] = await Promise.all([
    db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        originKind: issues.originKind,
        originId: issues.originId,
        status: issues.status,
      })
      .from(issues)
      .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null),
    // The member's active memberships, as a session sign-in loads them (middleware/auth.ts).
    db
      .select({
        companyId: companyMemberships.companyId,
        membershipRole: companyMemberships.membershipRole,
        status: companyMemberships.status,
      })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      )),
    db
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
      .then((rows) => rows[0] ?? null),
  ]);
  if (!issue) return false;
  // Only a current member hears about the company's issues, an instance admin included.
  if (!memberships.some((membership) => membership.companyId === input.companyId)) return false;

  const actor: AuthorizationActor = {
    type: "board",
    userId,
    companyIds: memberships.map((membership) => membership.companyId),
    memberships,
    isInstanceAdmin: Boolean(adminRole),
    source: "session",
  };
  const decision = await authorizationService(db).decide({
    actor,
    action: "issue:read",
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      originKind: issue.originKind,
      originId: issue.originId,
      status: issue.status,
    },
    scope: {
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
    },
  });
  return decision.allowed;
}
