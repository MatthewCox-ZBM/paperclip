import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { plugins } from "./plugins.js";
import { userSecretDefinitions } from "./user_secret_definitions.js";

/**
 * `plugin_user_secret_grants` table — a company member's consent for one
 * plugin to read their own value of one personal secret slot.
 *
 * One row per (plugin, company, member, slot). Only the member writes their
 * own rows. A revoked grant keeps its row with `revoked_at` set; granting again
 * clears it. The plugin reads the value only while `revoked_at` is null.
 */
export const pluginUserSecretGrants = pgTable(
  "plugin_user_secret_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    pluginId: uuid("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    userSecretDefinitionId: uuid("user_secret_definition_id")
      .notNull()
      .references(() => userSecretDefinitions.id, { onDelete: "cascade" }),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyPluginUserIdx: index("plugin_user_secret_grants_company_plugin_user_idx").on(
      table.companyId,
      table.pluginId,
      table.userId,
    ),
    definitionIdx: index("plugin_user_secret_grants_definition_idx").on(table.userSecretDefinitionId),
    grantUq: uniqueIndex("plugin_user_secret_grants_plugin_company_user_definition_uq").on(
      table.pluginId,
      table.companyId,
      table.userId,
      table.userSecretDefinitionId,
    ),
  }),
);
