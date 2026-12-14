/**
 * Personal secret grants for plugins: a company member's consent for one
 * plugin to read their own value of one personal secret slot
 * (`plugin_user_secret_grants`).
 *
 * Every method acts for the member it is given. The routes pass only the
 * signed-in user; the plugin secrets handler reads a grant before it resolves
 * a member's value. Values never pass through this service.
 */

import { and, asc, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyMemberships,
  companySecrets,
  pluginCompanySettings,
  pluginUserSecretGrants,
  userSecretDefinitions,
} from "@paperclipai/db";
import type { PluginUserSecretSlot } from "@paperclipai/shared";
import { notFound } from "../errors.js";

export interface PluginUserSecretGrantScope {
  companyId: string;
  /** `plugins.id`. */
  pluginId: string;
  userId: string;
}

export function pluginUserSecretGrantService(db: Db) {
  async function activeDefinitions(companyId: string) {
    return db
      .select({
        id: userSecretDefinitions.id,
        key: userSecretDefinitions.key,
        name: userSecretDefinitions.name,
        description: userSecretDefinitions.description,
      })
      .from(userSecretDefinitions)
      .where(and(
        eq(userSecretDefinitions.companyId, companyId),
        eq(userSecretDefinitions.status, "active"),
        isNull(userSecretDefinitions.deletedAt),
      ))
      .orderBy(asc(userSecretDefinitions.key));
  }

  async function activeDefinitionByKey(companyId: string, key: string) {
    const definition = (await activeDefinitions(companyId)).find((row) => row.key === key);
    if (!definition) throw notFound(`No active personal secret slot "${key}" in this company`);
    return definition;
  }

  async function slotsFor(scope: PluginUserSecretGrantScope, onlyDefinitionId?: string): Promise<PluginUserSecretSlot[]> {
    const definitions = (await activeDefinitions(scope.companyId))
      .filter((definition) => !onlyDefinitionId || definition.id === onlyDefinitionId);
    if (definitions.length === 0) return [];
    const definitionIds = definitions.map((definition) => definition.id);
    const [values, grants] = await Promise.all([
      db
        .select({ definitionId: companySecrets.userSecretDefinitionId })
        .from(companySecrets)
        .where(and(
          eq(companySecrets.companyId, scope.companyId),
          eq(companySecrets.scope, "user"),
          eq(companySecrets.ownerUserId, scope.userId),
          inArray(companySecrets.userSecretDefinitionId, definitionIds),
          ne(companySecrets.status, "deleted"),
        )),
      db
        .select({ definitionId: pluginUserSecretGrants.userSecretDefinitionId, grantedAt: pluginUserSecretGrants.grantedAt })
        .from(pluginUserSecretGrants)
        .where(and(
          eq(pluginUserSecretGrants.companyId, scope.companyId),
          eq(pluginUserSecretGrants.pluginId, scope.pluginId),
          eq(pluginUserSecretGrants.userId, scope.userId),
          inArray(pluginUserSecretGrants.userSecretDefinitionId, definitionIds),
          isNull(pluginUserSecretGrants.revokedAt),
        )),
    ]);
    const stored = new Set(values.map((row) => row.definitionId));
    const granted = new Map(grants.map((row) => [row.definitionId, row.grantedAt] as const));
    return definitions.map((definition) => ({
      definitionId: definition.id,
      key: definition.key,
      name: definition.name,
      description: definition.description ?? null,
      hasValue: stored.has(definition.id),
      granted: granted.has(definition.id),
      grantedAt: granted.get(definition.id)?.toISOString() ?? null,
    }));
  }

  return {
    /** The company's active personal secret slots, each with the member's own value and grant status. */
    listSlots: (scope: PluginUserSecretGrantScope) => slotsFor(scope),

    /** Grant the plugin the use of the member's value for one slot. Granting an active grant changes nothing. */
    async grant(scope: PluginUserSecretGrantScope, key: string): Promise<{ slot: PluginUserSecretSlot; changed: boolean }> {
      const definition = await activeDefinitionByKey(scope.companyId, key);
      const now = new Date();
      const inserted = await db
        .insert(pluginUserSecretGrants)
        .values({
          companyId: scope.companyId,
          pluginId: scope.pluginId,
          userId: scope.userId,
          userSecretDefinitionId: definition.id,
          grantedAt: now,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: pluginUserSecretGrants.id });
      let changed = inserted.length > 0;
      if (!changed) {
        const reopened = await db
          .update(pluginUserSecretGrants)
          .set({ grantedAt: now, revokedAt: null, updatedAt: now })
          .where(and(
            eq(pluginUserSecretGrants.companyId, scope.companyId),
            eq(pluginUserSecretGrants.pluginId, scope.pluginId),
            eq(pluginUserSecretGrants.userId, scope.userId),
            eq(pluginUserSecretGrants.userSecretDefinitionId, definition.id),
            // Only a revoked grant is reopened, so an active grant keeps its date.
            isNotNull(pluginUserSecretGrants.revokedAt),
          ))
          .returning({ id: pluginUserSecretGrants.id });
        changed = reopened.length > 0;
      }
      return { slot: (await slotsFor(scope, definition.id))[0]!, changed };
    },

    /** Revoke the member's grant for one slot. Revoking a grant that isn't active changes nothing. */
    async revoke(scope: PluginUserSecretGrantScope, key: string): Promise<{ slot: PluginUserSecretSlot; changed: boolean }> {
      const definition = await activeDefinitionByKey(scope.companyId, key);
      const now = new Date();
      const revoked = await db
        .update(pluginUserSecretGrants)
        .set({ revokedAt: now, updatedAt: now })
        .where(and(
          eq(pluginUserSecretGrants.companyId, scope.companyId),
          eq(pluginUserSecretGrants.pluginId, scope.pluginId),
          eq(pluginUserSecretGrants.userId, scope.userId),
          eq(pluginUserSecretGrants.userSecretDefinitionId, definition.id),
          isNull(pluginUserSecretGrants.revokedAt),
        ))
        .returning({ id: pluginUserSecretGrants.id });
      return { slot: (await slotsFor(scope, definition.id))[0]!, changed: revoked.length > 0 };
    },

    /**
     * The slot a plugin may read for a member, or null. Non-null only when the slot is active in the company, the
     * member is an active member of it, the plugin isn't disabled for it, and the member's grant is active.
     */
    async readableDefinition(scope: PluginUserSecretGrantScope, key: string): Promise<{ id: string } | null> {
      const [membership, settings, definition] = await Promise.all([
        db
          .select({ status: companyMemberships.status })
          .from(companyMemberships)
          .where(and(
            eq(companyMemberships.companyId, scope.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, scope.userId),
          ))
          .then((rows) => rows[0] ?? null),
        db
          .select({ enabled: pluginCompanySettings.enabled })
          .from(pluginCompanySettings)
          .where(and(eq(pluginCompanySettings.companyId, scope.companyId), eq(pluginCompanySettings.pluginId, scope.pluginId)))
          .then((rows) => rows[0] ?? null),
        activeDefinitions(scope.companyId).then((rows) => rows.find((row) => row.key === key) ?? null),
      ]);
      if (membership?.status !== "active" || settings?.enabled === false || !definition) return null;
      const grant = await db
        .select({ id: pluginUserSecretGrants.id })
        .from(pluginUserSecretGrants)
        .where(and(
          eq(pluginUserSecretGrants.companyId, scope.companyId),
          eq(pluginUserSecretGrants.pluginId, scope.pluginId),
          eq(pluginUserSecretGrants.userId, scope.userId),
          eq(pluginUserSecretGrants.userSecretDefinitionId, definition.id),
          isNull(pluginUserSecretGrants.revokedAt),
        ))
        .then((rows) => rows[0] ?? null);
      return grant ? { id: definition.id } : null;
    },
  };
}
