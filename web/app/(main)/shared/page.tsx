"use client";

import { useCallback, useEffect, useState } from "react";
import { Link2, Loader2 } from "lucide-react";
import { useNav } from "@/components/layout/TopBarContext";
import { api } from "@/lib/client/api";
import { toast } from "@/components/ui/Toaster";
import { dialogs } from "@/components/ui/Dialog";
import { LinksTable } from "@/components/share/LinksTable";
import type { ShareLinkRow } from "@/components/files/ShareDialog";

export default function SharedPage() {
  const { setBreadcrumbs } = useNav();
  const [links, setLinks] = useState<ShareLinkRow[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [canShare, setCanShare] = useState(true);
  const [canViewAll, setCanViewAll] = useState(false);
  const [viewAll, setViewAll] = useState(false);
  useEffect(() => setBreadcrumbs([{ label: "Shared links", href: "/shared" }]), [setBreadcrumbs]);
  const load = useCallback(async () => {
    try {
      const d = await api<{ enabled: boolean; canShare?: boolean; canViewAll?: boolean; links: ShareLinkRow[] }>(`/api/shares${viewAll ? "?all=1" : ""}`);
      setLinks(d.links);
      setEnabled(d.enabled);
      setCanShare(d.canShare !== false);
      setCanViewAll(Boolean(d.canViewAll));
    } catch (e) {
      toast.error((e as Error).message);
      setLinks([]);
    }
  }, [viewAll]);
  useEffect(() => {
    load();
  }, [load]);
  const toggleRevoke = async (id: string, currentlyRevoked: boolean) => {
    await api(`/api/shares/${id}`, { method: "PATCH", json: { revoke: !currentlyRevoked } }).catch((e) => toast.error((e as Error).message));
    load();
  };
  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold flex items-center gap-2"><Link2 size={19} /> Shared links</h1>
          <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">
            {viewAll ? "All shared links created across every account." : "Links you\u0027ve created. Deleting a link makes it stop working immediately."}
          </p>
        </div>
        {canViewAll && (
          <div className="inline-flex rounded-lg border p-0.5 bg-[hsl(var(--muted)/0.4)] self-start shrink-0">
            <button
              type="button"
              onClick={() => setViewAll(false)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${!viewAll ? "bg-[hsl(var(--background))] shadow-sm" : "text-[hsl(var(--muted-foreground))]"}`}
            >
              My links
            </button>
            <button
              type="button"
              onClick={() => setViewAll(true)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${viewAll ? "bg-[hsl(var(--background))] shadow-sm" : "text-[hsl(var(--muted-foreground))]"}`}
            >
              All users&apos; links
            </button>
          </div>
        )}
      </div>
      {!canShare && <p className="text-sm text-amber-600">Creating new share links is disabled for your account.</p>}
      {canShare && !enabled && <p className="text-sm text-amber-600">Sharing is currently turned off by the Owner, so none of these links work right now.</p>}
      {!links ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
      ) : (
        <LinksTable
          links={links}
          showCreator={viewAll}
          emptyHint={canShare && enabled ? undefined : ""}
          onToggleActive={toggleRevoke}
          onDelete={async (id) => {
            if (!(await dialogs.confirm({ title: "Delete this link?", message: "Anyone using it will lose access.", confirmLabel: "Delete", danger: true }))) return;
            await api(`/api/shares/${id}`, { method: "DELETE" }).catch((e) => toast.error((e as Error).message));
            load();
          }}
        />
      )}
    </div>
  );
}
