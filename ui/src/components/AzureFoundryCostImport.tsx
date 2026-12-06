import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CurrentBoardAccess } from "@/api/access";
import { accessApi } from "@/api/access";
import { aiConnectionsApi } from "@/api/ai-connections";
import { costsApi } from "@/api/costs";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";

const DAY_MS = 86_400_000;
const MAX_DAYS = 31;
const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Client mirror of the import route's rule: company owners and admins, the trusted local board, or an instance admin. */
function canImportProviderCosts(companyId: string, access: CurrentBoardAccess | undefined): boolean {
  if (!access) return false;
  if (access.source === "local_implicit" || access.isInstanceAdmin) return true;
  const membership = access.memberships?.find((item) => item.companyId === companyId && item.status === "active");
  return membership?.membershipRole === "owner" || membership?.membershipRole === "admin";
}

/** The finance queries the Costs page reads, whose keys start with one of these, for this company. */
const FINANCE_QUERY_PREFIXES = new Set(["finance-summary", "finance-by-biller", "finance-by-kind", "finance-events"]);

/**
 * Imports Azure's daily charges for the resource behind one of the company's Azure AI Foundry connections. Shown to
 * company admins when the company has a Foundry connection; the server checks the same rule.
 */
export function AzureFoundryCostImport({ companyId, now = Date.now }: { companyId: string; now?: () => number }) {
  const queryClient = useQueryClient();
  const formId = useId();
  const access = useQuery({ queryKey: queryKeys.access.currentBoardAccess, queryFn: () => accessApi.getCurrentBoardAccess() });
  const connections = useQuery({ queryKey: ["ai-connections", companyId], queryFn: () => aiConnectionsApi.list(companyId), enabled: !!companyId });
  const foundry = (connections.data?.connections ?? []).filter((connection) => connection.routing?.kind === "azure_foundry");

  // Azure settles a day's charges over a few days; by default, the last seven completed UTC days.
  const yesterday = utcDay(Math.floor(now() / DAY_MS) * DAY_MS - DAY_MS);
  const [open, setOpen] = useState(false);
  const [connectionId, setConnectionId] = useState("");
  const [from, setFrom] = useState(() => utcDay(Date.parse(yesterday) - 6 * DAY_MS));
  const [through, setThrough] = useState(yesterday);
  const selected = foundry.find((connection) => connection.id === connectionId) ?? foundry[0];
  const days = (Date.parse(through) - Date.parse(from)) / DAY_MS + 1;
  const periodError = !from || !through || !Number.isFinite(days) ? "Choose a start and an end date."
    : days < 1 ? "The end date must not be before the start date."
    : days > MAX_DAYS ? `Choose up to ${MAX_DAYS} days.`
    : through > yesterday ? "Choose completed days: the end date must be yesterday (UTC) or earlier."
    : null;

  const importCosts = useMutation({
    mutationFn: () => costsApi.importProviderCosts(companyId, {
      provider: "azure_foundry", connectionId: selected!.id, from, to: utcDay(Date.parse(through) + DAY_MS),
    }),
    onSuccess: () => queryClient.invalidateQueries({ predicate: (query) => {
      const [key] = query.queryKey;
      return Array.isArray(key) && FINANCE_QUERY_PREFIXES.has(String(key[0])) && key[1] === companyId;
    } }),
  });

  if (!foundry.length || !canImportProviderCosts(companyId, access.data)) return null;
  const result = importCosts.data;
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => { importCosts.reset(); setOpen(true); }}>Import Azure costs</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Import Azure costs</DialogTitle>
          <DialogDescription>
            Reads Azure&apos;s daily usage charges for the Azure AI Foundry resource behind a connection, with the Paperclip host&apos;s
            Azure CLI sign-in. Azure bills the whole resource, so if others use it too, their charges are included.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (!periodError && selected) importCosts.mutate(); }}>
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Foundry connection</span>
            <NativeSelect value={selected?.id ?? ""} onChange={(event) => setConnectionId(event.target.value)} disabled={importCosts.isPending}>
              {foundry.map((connection) => <option key={connection.id} value={connection.id}>{connection.name}</option>)}
            </NativeSelect>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">From</span>
              <Input type="date" value={from} max={yesterday} onChange={(event) => setFrom(event.target.value)} disabled={importCosts.isPending} />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">Through</span>
              <Input type="date" value={through} max={yesterday} onChange={(event) => setThrough(event.target.value)} disabled={importCosts.isPending} />
            </label>
          </div>
          <p className="text-xs text-muted-foreground">
            Dates are UTC days. Azure can take up to three days to settle a day&apos;s charges; importing the same days again records
            only the changes. Imported totals appear under provider API cost reports, never as spend or against budgets.
          </p>
          {periodError && <p role="alert" className="text-sm text-destructive">{periodError}</p>}
          {importCosts.error && <p role="alert" className="text-sm text-destructive">{importCosts.error.message}</p>}
          {result && <p role="status" className="text-sm">
            Read {result.daysRead} {result.daysRead === 1 ? "day" : "days"}; {result.eventsCreated === 0 ? "nothing changed"
              : `recorded ${result.eventsCreated} ${result.eventsCreated === 1 ? "change" : "changes"}`}.
          </p>}
        </form>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Close</Button>
          <Button type="submit" form={formId} disabled={!!periodError || !selected || importCosts.isPending}>
            {importCosts.isPending ? "Importing…" : "Import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
