import type { LucideIcon } from "lucide-react";
import type { PluginUiContribution } from "@/api/plugins";
import { pluginPageRoutes } from "./plugin-page-routes";

export type MoreDestinationSection = "workspace" | "system" | "experimental" | "plugins";

export interface MoreDestination {
  label: string;
  to: string;
  icon: LucideIcon;
  section: MoreDestinationSection;
}

export interface MoreMenuEntry {
  destination: MoreDestination;
  separatorBefore: boolean;
}

export function pluginPageDestinations(
  contributions: readonly PluginUiContribution[] | undefined,
  icon: LucideIcon,
): MoreDestination[] {
  return pluginPageRoutes(contributions)
    .map((route): MoreDestination => ({ label: route.label, to: route.path, icon, section: "plugins" }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.to.localeCompare(b.to));
}

export function moreMenuEntries(destinations: readonly MoreDestination[]): MoreMenuEntry[] {
  return destinations.map((destination, index) => ({
    destination,
    separatorBefore: index > 0 && destinations[index - 1].section !== destination.section,
  }));
}
