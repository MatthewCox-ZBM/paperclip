import type { PluginUiContribution } from "@/api/plugins";

export interface PluginPageRoute {
  label: string;
  path: string;
}

export function pluginPageRoutes(contributions: readonly PluginUiContribution[] | undefined): PluginPageRoute[] {
  const seen = new Set<string>();
  const routes: PluginPageRoute[] = [];
  for (const contribution of contributions ?? []) {
    for (const slot of contribution.slots) {
      if (slot.type !== "page") continue;
      const path = slot.routePath ? `/${slot.routePath}` : `/plugins/${contribution.pluginId}`;
      if (seen.has(path)) continue;
      seen.add(path);
      routes.push({ label: slot.displayName, path });
    }
  }
  return routes;
}

export function pluginPageRouteRoots(contributions: readonly PluginUiContribution[] | undefined): Set<string> {
  return new Set(pluginPageRoutes(contributions).map((route) => route.path.split("/")[1]!.toLowerCase()));
}
