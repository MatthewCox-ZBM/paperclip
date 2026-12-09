import type { LucideIcon } from "lucide-react";
import type { PluginUiContribution } from "@/api/plugins";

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
  const seen = new Set<string>();
  const pages: MoreDestination[] = [];
  for (const contribution of contributions ?? []) {
    for (const slot of contribution.slots) {
      if (slot.type !== "page") continue;
      const to = slot.routePath ? `/${slot.routePath}` : `/plugins/${contribution.pluginId}`;
      if (seen.has(to)) continue;
      seen.add(to);
      pages.push({ label: slot.displayName, to, icon, section: "plugins" });
    }
  }
  return pages.sort((a, b) => a.label.localeCompare(b.label) || a.to.localeCompare(b.to));
}

export function moreMenuEntries(destinations: readonly MoreDestination[]): MoreMenuEntry[] {
  return destinations.map((destination, index) => ({
    destination,
    separatorBefore: index > 0 && destinations[index - 1].section !== destination.section,
  }));
}
