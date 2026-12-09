import { describe, expect, it } from "vitest";
import { Boxes, Puzzle, Search, Settings } from "lucide-react";
import type { PluginUiContribution } from "@/api/plugins";
import { buildPinnedNavigationItems } from "@/components/CoordinatorSidebar";
import { moreMenuEntries, pluginPageDestinations, type MoreDestination } from "./coordinator-more-destinations";
import { pluginPageRouteRoots, pluginPageRoutes } from "./plugin-page-routes";

function contribution(pluginId: string, slots: PluginUiContribution["slots"]): PluginUiContribution {
  return { pluginId, pluginKey: `key.${pluginId}`, displayName: pluginId, version: "1.0.0", uiEntryFile: "index.js", slots, launchers: [] };
}

const contributions = [
  contribution("arbitration", [
    { type: "page", id: "page", displayName: "Arbitration", exportName: "Page", routePath: "arbitration" },
    { type: "sidebar", id: "link", displayName: "Arbitration link", exportName: "Link" },
  ]),
  contribution("wiki", [{ type: "page", id: "page", displayName: "Wiki", exportName: "Page" }]),
  contribution("settings-only", [{ type: "settingsPage", id: "settings", displayName: "Settings", exportName: "Settings", routePath: "only" }]),
  contribution("clash", [{ type: "page", id: "page", displayName: "Another arbitration", exportName: "Page", routePath: "arbitration" }]),
] as PluginUiContribution[];

describe("pluginPageRoutes and pluginPageRouteRoots", () => {
  it("maps each plugin page to one company-free route, by its route path or its plugin id", () => {
    expect(pluginPageRoutes(contributions)).toEqual([
      { label: "Arbitration", path: "/arbitration" },
      { label: "Wiki", path: "/plugins/wiki" },
    ]);
    expect([...pluginPageRouteRoots(contributions)].sort()).toEqual(["arbitration", "plugins"]);
  });

  it("has no routes before the contributions load", () => {
    expect(pluginPageRoutes(undefined)).toEqual([]);
    expect(pluginPageRouteRoots(undefined).size).toBe(0);
  });
});

describe("pluginPageDestinations", () => {
  it("lists each plugin page by its company-free route, sorted by name", () => {
    expect(pluginPageDestinations([...contributions].reverse(), Puzzle)).toEqual([
      { label: "Another arbitration", to: "/arbitration", icon: Puzzle, section: "plugins" },
      { label: "Wiki", to: "/plugins/wiki", icon: Puzzle, section: "plugins" },
    ]);
  });
});

describe("moreMenuEntries", () => {
  it("puts a separator before each new section only", () => {
    const destinations: MoreDestination[] = [
      { label: "Search", to: "/search", icon: Search, section: "workspace" },
      { label: "Settings", to: "/settings", icon: Settings, section: "system" },
      { label: "Cases", to: "/cases", icon: Boxes, section: "experimental" },
      ...pluginPageDestinations(contributions, Puzzle),
    ];
    expect(moreMenuEntries(destinations).map((entry) => [entry.destination.label, entry.separatorBefore])).toEqual([
      ["Search", false],
      ["Settings", true],
      ["Cases", true],
      ["Arbitration", true],
      ["Wiki", false],
    ]);
  });
});

describe("buildPinnedNavigationItems", () => {
  it("shows a pinned plugin page and drops a pin whose plugin is gone", () => {
    const items = buildPinnedNavigationItems(["/arbitration", "/removed-plugin"], [], pluginPageDestinations(contributions, Puzzle));
    expect(items.map((item) => [item.key, "to" in item ? item.to : null, item.label])).toEqual([["/arbitration", "/arbitration", "Arbitration"]]);
  });
});
