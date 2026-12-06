import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AiManagedConnectionSummary, ConnectionGrant } from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";
import { retryTransientOnly } from "@/lib/query-client";
import { Button } from "@/components/ui/button";
import { AI_PROVIDERS, aiMethodLabel } from "./model";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { queryKeys } from "@/lib/queryKeys";

/** Provider profile loading is independent of account access and maintenance controls. */
export function AiConnectionAccountDetails({ account, grant }: {
  account: AiManagedConnectionSummary;
  grant: ConnectionGrant;
}) {
  const isChatGpt = account.provider === "openai" && account.method === "subscription" && !account.routing;
  // An Azure AI Foundry connection's account is the Paperclip host's Azure CLI sign-in. Check it even while the
  // connection needs attention: that is how an `az login` on the host is noticed.
  const foundry = account.routing?.kind === "azure_foundry";
  const canLookUp = foundry ? account.status !== "revoked"
    : !account.routing && (account.provider === "anthropic" || isChatGpt) && account.method === "subscription" && account.status === "connected";
  const queryClient = useQueryClient();
  const identity = useQuery({
    queryKey: ["ai-account-identity", account.companyId, account.id, grant.id, grant.updatedAt],
    queryFn: ({ signal }) => aiConnectionsApi.accountIdentity(account.companyId, account.id, grant.id, { signal }),
    enabled: canLookUp,
    staleTime: 5 * 60_000,
    retry: retryTransientOnly(0),
  });
  // Connection lists read the host's last sign-in result; refresh them after each check.
  useEffect(() => {
    if (!foundry || !identity.data) return;
    void queryClient.invalidateQueries({ queryKey: ["ai-connections", account.companyId] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(account.companyId) });
  }, [foundry, identity.data, account.companyId, queryClient]);
  const accountLabel = identity.data?.accountLabel ?? account.accountLabel;
  const message = identity.error ? describeError(identity.error).body : identity.data?.message;
  const retryable = identity.isError || identity.data?.status === "error";
  return (
    <section className="space-y-3" aria-label="Connected account">
      <h3 className="text-sm font-semibold">Connected account</h3>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <dt className="text-muted-foreground">{foundry ? "Azure account (Paperclip host)" : `${AI_PROVIDERS[account.provider].name} account`}</dt>
        <dd className={cn("break-words", ANALYTICS_MASK_CLASS)}>{accountLabel ?? "Not available"}</dd>
        {(isChatGpt || identity.data?.organizationLabel) && <>
          <dt className="text-muted-foreground">{isChatGpt ? "ChatGPT workspace" : foundry ? "Entra tenant" : "Organization"}</dt>
          <dd className={cn("break-words", ANALYTICS_MASK_CLASS)}>{identity.data?.organizationLabel ?? (identity.isPending && canLookUp ? "Checking…" : "Not available")}</dd>
        </>}
        <dt className="text-muted-foreground">Sign-in method</dt>
        <dd>{aiMethodLabel(account.provider, account.method)}</dd>
        <dt className="text-muted-foreground">Access</dt>
        <dd>{account.ownership === "shared" ? "Company shared" : `Personal · ${account.ownerName ?? "Account owner"}`}</dd>
      </dl>
      {canLookUp && identity.isPending && <p role="status" className="text-xs text-muted-foreground">{foundry ? "Checking the Paperclip host's Azure CLI sign-in…" : "Checking account details…"}</p>}
      {message && <p role={retryable ? "alert" : undefined} className="text-xs text-muted-foreground">{message}</p>}
      {retryable && <Button variant="outline" size="sm" disabled={identity.isFetching} onClick={() => void identity.refetch()}>{foundry ? "Check again" : "Retry account check"}</Button>}
    </section>
  );
}
