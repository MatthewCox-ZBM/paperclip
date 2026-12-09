import { useContext, useMemo } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { pluginsApi } from "@/api/plugins";
import { pluginPageRouteRoots } from "@/lib/plugin-page-routes";
import { queryKeys } from "@/lib/queryKeys";

let detachedClient: QueryClient | null = null;
const getDetachedClient = () => detachedClient ??= new QueryClient();

export function usePluginPageRouteRoots(enabled: boolean): { roots: ReadonlySet<string>; loaded: boolean } {
  const contextClient = useContext(QueryClientContext);
  const active = enabled && contextClient != null;
  const query = useQuery({
    queryKey: queryKeys.plugins.uiContributions,
    queryFn: () => pluginsApi.listUiContributions(),
    enabled: active,
  }, contextClient ?? getDetachedClient());
  const roots = useMemo(() => pluginPageRouteRoots(query.data), [query.data]);
  return { roots, loaded: !active || !query.isPending };
}
