/**
 * The signed-in member's personal secret grants for one plugin.
 *
 * | Method | Path | Description |
 * |--------|------|-------------|
 * | GET | /companies/:companyId/plugins/:pluginId/me/secret-grants | The company's personal secret slots, each with the member's value and grant status |
 * | PUT | /companies/:companyId/plugins/:pluginId/me/secret-grants/:key | Grant the plugin the use of the member's value for one slot |
 * | DELETE | /companies/:companyId/plugins/:pluginId/me/secret-grants/:key | Revoke that grant |
 *
 * Every route acts for the signed-in user only: no route takes a user id, so
 * nobody, an admin included, can grant or revoke for someone else. Values are
 * never read or returned here. `:pluginId` is the plugin's id or key.
 */

import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { logActivity } from "../services/index.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import { pluginUserSecretGrantService } from "../services/plugin-user-secret-grants.js";
import { notFound, unauthorized, unprocessable } from "../errors.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The capability a plugin declares to read members' personal secrets. */
const USER_SECRET_CAPABILITY = "secrets.read-user-ref";

export function pluginUserSecretGrantRoutes(db: Db) {
  const router = Router();
  const registry = pluginRegistryService(db);
  const grants = pluginUserSecretGrantService(db);

  /** The company, plugin and signed-in member a request acts for. */
  async function scopeOf(req: Request) {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = req.actor.userId;
    if (!userId) throw unauthorized("User identity required for personal secret grants");
    const pluginParam = req.params.pluginId as string;
    const plugin = UUID.test(pluginParam)
      ? (await registry.getById(pluginParam)) ?? (await registry.getByKey(pluginParam))
      : await registry.getByKey(pluginParam);
    if (!plugin) throw notFound("Plugin not found");
    return { companyId, userId, plugin };
  }

  router.get("/companies/:companyId/plugins/:pluginId/me/secret-grants", async (req, res) => {
    const { companyId, userId, plugin } = await scopeOf(req);
    res.json(await grants.listSlots({ companyId, pluginId: plugin.id, userId }));
  });

  router.put("/companies/:companyId/plugins/:pluginId/me/secret-grants/:key", async (req, res) => {
    const { companyId, userId, plugin } = await scopeOf(req);
    if (!plugin.manifestJson.capabilities.includes(USER_SECRET_CAPABILITY)) {
      throw unprocessable(`${plugin.pluginKey} doesn't use personal secrets, so it can't be granted one`);
    }
    const key = req.params.key as string;
    const { slot, changed } = await grants.grant({ companyId, pluginId: plugin.id, userId }, key);
    if (changed) {
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "plugin.user_secret_grant.granted",
        entityType: "plugin",
        entityId: plugin.id,
        details: { pluginKey: plugin.pluginKey, userSecretDefinitionId: slot.definitionId, key: slot.key },
      });
    }
    res.json(slot);
  });

  router.delete("/companies/:companyId/plugins/:pluginId/me/secret-grants/:key", async (req, res) => {
    const { companyId, userId, plugin } = await scopeOf(req);
    const key = req.params.key as string;
    const { slot, changed } = await grants.revoke({ companyId, pluginId: plugin.id, userId }, key);
    if (changed) {
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "plugin.user_secret_grant.revoked",
        entityType: "plugin",
        entityId: plugin.id,
        details: { pluginKey: plugin.pluginKey, userSecretDefinitionId: slot.definitionId, key: slot.key },
      });
    }
    res.json(slot);
  });

  return router;
}
