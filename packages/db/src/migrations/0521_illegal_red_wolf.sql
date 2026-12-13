CREATE TABLE "plugin_user_secret_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"plugin_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"user_secret_definition_id" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plugin_user_secret_grants" ADD CONSTRAINT "plugin_user_secret_grants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_user_secret_grants" ADD CONSTRAINT "plugin_user_secret_grants_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_user_secret_grants" ADD CONSTRAINT "plugin_user_secret_grants_user_secret_definition_id_user_secret_definitions_id_fk" FOREIGN KEY ("user_secret_definition_id") REFERENCES "public"."user_secret_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plugin_user_secret_grants_company_plugin_user_idx" ON "plugin_user_secret_grants" USING btree ("company_id","plugin_id","user_id");--> statement-breakpoint
CREATE INDEX "plugin_user_secret_grants_definition_idx" ON "plugin_user_secret_grants" USING btree ("user_secret_definition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_user_secret_grants_plugin_company_user_definition_uq" ON "plugin_user_secret_grants" USING btree ("plugin_id","company_id","user_id","user_secret_definition_id");