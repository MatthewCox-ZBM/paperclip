import { useContext } from "react";
import { useQuery } from "@tanstack/react-query";
import { pluginsApi } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { PluginConfigForm } from "@/components/PluginConfigForm";
import type { JsonSchemaNode } from "@/components/JsonSchemaForm";
import { PluginBridgeContext } from "./bridge.js";

export interface PluginSdkConfigFormProps {
  fields?: readonly string[];
  prepareSave?: (config: Record<string, unknown>) => Record<string, unknown>;
  onSaved?: (config: Record<string, unknown>) => void;
}

/**
 * The plugin UI kit's `PluginConfigForm`: the host settings form for the
 * rendering plugin's own `instanceConfigSchema`, in the active company. The
 * plugin and company come from the bridge context, so a plugin can show and
 * save only its own settings.
 */
export function PluginSdkConfigForm({ fields, prepareSave, onSaved }: PluginSdkConfigFormProps) {
  const bridge = useContext(PluginBridgeContext);
  const pluginId = bridge?.pluginId ?? "";
  const companyId = bridge?.hostContext.companyId ?? null;

  const pluginQuery = useQuery({
    queryKey: queryKeys.plugins.detail(pluginId),
    queryFn: () => pluginsApi.get(pluginId),
    enabled: !!pluginId,
  });
  const configQuery = useQuery({
    queryKey: queryKeys.plugins.config(pluginId, companyId ?? ""),
    queryFn: () => pluginsApi.getConfig(pluginId, companyId!),
    enabled: !!pluginId && !!companyId,
  });

  if (!bridge) {
    throw new Error("PluginConfigForm must be rendered inside a plugin UI slot.");
  }
  if (!companyId) {
    return <p className="text-sm text-muted-foreground">Select an organization to edit this plugin's settings.</p>;
  }
  const plugin = pluginQuery.data;
  const schema = plugin?.manifestJson?.instanceConfigSchema as JsonSchemaNode | undefined;
  if (pluginQuery.error) {
    return <p className="text-sm text-destructive">This plugin's settings could not be loaded.</p>;
  }
  if (!plugin) {
    return <p className="text-sm text-muted-foreground">Loading configuration...</p>;
  }
  if (!schema) {
    return <p className="text-sm text-muted-foreground">This plugin has no settings.</p>;
  }
  return (
    <PluginConfigForm
      pluginId={pluginId}
      companyId={companyId}
      schema={schema}
      initialValues={configQuery.data?.configJson}
      needsInitialSave={configQuery.isSuccess && configQuery.data === null}
      isLoading={configQuery.isLoading}
      pluginStatus={plugin.status}
      supportsConfigTest={(plugin as unknown as { supportsConfigTest?: boolean }).supportsConfigTest === true}
      fields={fields}
      prepareSave={prepareSave}
      onSaved={onSaved}
    />
  );
}
