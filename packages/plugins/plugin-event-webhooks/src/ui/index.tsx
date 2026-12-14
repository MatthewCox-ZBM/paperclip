import type { PluginSettingsPageProps } from "@paperclipai/plugin-sdk/ui";
import { CompanyWebhooks } from "./company.js";

/** The plugin's settings: the company webhooks, Outbound and Inbound. */
export function SettingsPage(_props: PluginSettingsPageProps) {
  return <CompanyWebhooks />;
}

export { MyWebhooksPage, MyWebhooksSidebarLink } from "./personal.js";
