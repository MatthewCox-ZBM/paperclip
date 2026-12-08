import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { describeError } from "@/api/errors";
import { pluginsApi } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "@/components/ui/button";
import {
  JsonSchemaForm,
  validateJsonSchemaForm,
  getDefaultValues,
  type JsonSchemaNode,
} from "@/components/JsonSchemaForm";

// ---------------------------------------------------------------------------
// PluginConfigForm — auto-generated form for instanceConfigSchema
// ---------------------------------------------------------------------------

export interface PluginConfigFormProps {
  pluginId: string;
  companyId: string | null;
  schema: JsonSchemaNode;
  initialValues?: Record<string, unknown>;
  needsInitialSave: boolean;
  isLoading?: boolean;
  /** Current plugin lifecycle status — "Test Configuration" only available when `ready`. */
  pluginStatus?: string;
  /** Whether the plugin worker implements `validateConfig`. */
  supportsConfigTest?: boolean;
  /**
   * Show, check and save only these top-level properties. A save keeps the
   * other properties as last saved. All properties when absent.
   */
  fields?: readonly string[];
  /**
   * Changes the configuration (every property) before it is checked and saved,
   * e.g. to fill in generated ids.
   */
  prepareSave?: (config: Record<string, unknown>) => Record<string, unknown>;
  /** Called with the saved configuration after a save succeeds. */
  onSaved?: (config: Record<string, unknown>) => void;
}

function pick(values: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in values) picked[key] = values[key];
  }
  return picked;
}

/** The schema with only `fields` among its top-level properties and required names. */
export function schemaForFields(schema: JsonSchemaNode, fields?: readonly string[]): JsonSchemaNode {
  if (!fields) return schema;
  const keep = new Set(fields);
  const properties = Object.fromEntries(
    Object.entries(schema.properties ?? {}).filter(([key]) => keep.has(key)),
  );
  return {
    ...schema,
    properties,
    ...(schema.required ? { required: schema.required.filter((key) => keep.has(key)) } : {}),
  };
}

/**
 * Inner component that manages form state, validation, save, and "Test Configuration"
 * for the auto-generated plugin config form.
 *
 * Separated from PluginSettings to isolate re-render scope — only the form
 * re-renders on field changes, not the entire page. Plugins render it through
 * the plugin UI kit's `PluginConfigForm`.
 */
export function PluginConfigForm({
  pluginId,
  companyId,
  schema,
  initialValues,
  needsInitialSave,
  isLoading,
  pluginStatus,
  supportsConfigTest,
  fields,
  prepareSave,
  onSaved,
}: PluginConfigFormProps) {
  const queryClient = useQueryClient();

  // A plugin can pass a new `fields` array on every render; key on its contents.
  const fieldsKey = fields ? fields.join("\u0000") : null;
  const shownFields = useMemo(() => (fieldsKey === null ? undefined : fieldsKey.split("\u0000")), [fieldsKey]);
  const formSchema = useMemo(() => schemaForFields(schema, shownFields), [schema, shownFields]);

  // Form values: start with saved values, fall back to schema defaults
  const [values, setValues] = useState<Record<string, unknown>>(() => ({
    ...getDefaultValues(schema),
    ...(initialValues ?? {}),
  }));

  // Sync when saved config loads asynchronously — only on first load so we
  // don't overwrite in-progress user edits if the query refetches (e.g. on
  // window focus).
  const hasHydratedRef = useRef(false);
  useEffect(() => {
    hasHydratedRef.current = false;
    setValues(getDefaultValues(schema));
  }, [companyId, pluginId, schema]);

  useEffect(() => {
    if (initialValues && !hasHydratedRef.current) {
      hasHydratedRef.current = true;
      setValues({
        ...getDefaultValues(schema),
        ...initialValues,
      });
    }
  }, [initialValues, schema]);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saveMessage, setSaveMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const savedValues = useMemo(
    () => ({ ...getDefaultValues(schema), ...(initialValues ?? {}) }),
    [schema, initialValues],
  );
  const shown = useCallback(
    (config: Record<string, unknown>) => (shownFields ? pick(config, shownFields) : config),
    [shownFields],
  );

  // Dirty tracking: compare the shown fields against the saved values
  const isDirty = JSON.stringify(shown(values)) !== JSON.stringify(shown(savedValues));

  /** The configuration a save sends: the shown fields over the saved values, then prepareSave. */
  const configToSave = useCallback(() => {
    const merged = shownFields ? { ...savedValues, ...pick(values, shownFields) } : values;
    return prepareSave ? prepareSave(merged) : merged;
  }, [shownFields, savedValues, values, prepareSave]);

  // Save mutation
  const saveMutation = useMutation({
    mutationFn: ({ pluginId, companyId, configJson }: { pluginId: string; companyId: string | null; configJson: Record<string, unknown> }) => {
      if (!companyId) throw new Error("Select an organization before saving plugin configuration.");
      return pluginsApi.saveConfig(pluginId, companyId, configJson);
    },
    onSuccess: (savedConfig, { pluginId, companyId }) => {
      setSaveMessage({ type: "success", text: "Configuration saved." });
      setTestResult(null);
      // Show what was saved, including values prepareSave filled in.
      setValues({ ...getDefaultValues(schema), ...savedConfig.configJson });
      if (companyId) {
        queryClient.setQueryData(queryKeys.plugins.config(pluginId, companyId), savedConfig);
        queryClient.invalidateQueries({ queryKey: queryKeys.plugins.config(pluginId, companyId) });
      }
      onSaved?.(savedConfig.configJson);
      // Clear success message after 3s
      setTimeout(() => setSaveMessage(null), 3000);
    },
    onError: (err: Error) => {
      setSaveMessage({ type: "error", text: describeError(err).body });
    },
  });

  // Test configuration mutation
  const testMutation = useMutation({
    mutationFn: (configJson: Record<string, unknown>) => {
      if (!companyId) throw new Error("Select an organization before testing plugin configuration.");
      return pluginsApi.testConfig(pluginId, companyId, configJson);
    },
    onSuccess: (result) => {
      if (result.valid) {
        setTestResult({ type: "success", text: "Configuration test passed." });
      } else {
        setTestResult({ type: "error", text: result.message || "Configuration test failed." });
      }
    },
    onError: (err: Error) => {
      setTestResult({ type: "error", text: describeError(err).body });
    },
  });

  const handleChange = useCallback((newValues: Record<string, unknown>) => {
    setValues(newValues);
    // Clear field-level errors as the user types
    setErrors({});
    setSaveMessage(null);
  }, []);

  const handleSave = useCallback(() => {
    const configJson = configToSave();
    // Validate before saving
    const validationErrors = validateJsonSchemaForm(formSchema, configJson);
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      return;
    }
    setErrors({});
    saveMutation.mutate({ pluginId, companyId, configJson });
  }, [configToSave, formSchema, saveMutation, pluginId, companyId]);

  const handleTestConnection = useCallback(() => {
    const configJson = configToSave();
    // Validate before testing
    const validationErrors = validateJsonSchemaForm(formSchema, configJson);
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      return;
    }
    setErrors({});
    setTestResult(null);
    testMutation.mutate(configJson);
  }, [configToSave, formSchema, testMutation]);

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading configuration...
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <JsonSchemaForm
        schema={formSchema}
        values={values}
        onChange={handleChange}
        errors={errors}
        disabled={saveMutation.isPending}
      />

      {/* Status messages */}
      {saveMessage && (
        <div
          className={`text-sm p-2 rounded border ${
            saveMessage.type === "success"
              ? "text-green-700 bg-green-50 border-green-200 dark:text-green-400 dark:bg-green-950/30 dark:border-green-900"
              : "text-destructive bg-destructive/10 border-destructive/20"
          }`}
        >
          {saveMessage.text}
        </div>
      )}

      {testResult && (
        <div
          className={`text-sm p-2 rounded border ${
            testResult.type === "success"
              ? "text-green-700 bg-green-50 border-green-200 dark:text-green-400 dark:bg-green-950/30 dark:border-green-900"
              : "text-destructive bg-destructive/10 border-destructive/20"
          }`}
        >
          {testResult.text}
        </div>
      )}

      {/* Action buttons */}
      <div className="flex items-center gap-2 pt-2">
        <Button
          onClick={handleSave}
          disabled={saveMutation.isPending || (!isDirty && !needsInitialSave)}
          size="sm"
        >
          {saveMutation.isPending ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Saving...
            </>
          ) : (
            "Save Configuration"
          )}
        </Button>
        {pluginStatus === "ready" && supportsConfigTest && (
          <Button
            variant="outline"
            onClick={handleTestConnection}
            disabled={testMutation.isPending || !companyId}
            size="sm"
          >
            {testMutation.isPending ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Testing...
              </>
            ) : (
              "Test Configuration"
            )}
          </Button>
        )}
      </div>
    </div>
  );
}
