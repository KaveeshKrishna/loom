"use client";

import { useEffect, useState } from "react";
import { Folder, Loader2, ChevronRight, AlertTriangle } from "lucide-react";
import { Dialog } from "@/components/ui/Dialog";

interface FolderRow {
  id: string;
  name: string;
  type: "FILE" | "DIRECTORY";
}

export function DriveFolderPicker({
  accountId,
  title = "Choose Google Drive folder",
  onCancel,
  onPick,
}: {
  accountId: string;
  title?: string;
  onCancel: () => void;
  onPick: (folderId: string, folderName: string) => void;
}) {
  // Start empty so the server resolves the user's effective root (access.rootFolderId ?? "root").
  const [folderId, setFolderId] = useState("");
  const [crumbs, setCrumbs] = useState<{ id: string; name: string }[]>([]);
  const [items, setItems] = useState<FolderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    const qs = new URLSearchParams({ section: "my-drive", type: "folders" });
    if (folderId) qs.set("folderId", folderId);
    fetch(`/api/gdrive/accounts/${accountId}/files?${qs.toString()}`, { signal: ctrl.signal, cache: "no-store" })
      .then((r) => (r.ok ? r.json() : r.json().then((d) => Promise.reject(new Error(d.error || `Failed to list folders (${r.status})`)))))
      .then((d) => {
        if (!alive) return;
        setItems((d.items ?? []).filter((i: FolderRow) => i.type === "DIRECTORY"));
        if (Array.isArray(d.breadcrumbs) && d.breadcrumbs.length > 0) setCrumbs(d.breadcrumbs);
      })
      .catch((err) => {
        if (!alive || err?.name === "AbortError") return;
        setItems([]);
        setError((err as Error).message || "Could not load Google Drive folders.");
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [accountId, folderId, reloadTick]);

  const current = crumbs[crumbs.length - 1] ?? { id: folderId || "root", name: "Folder" };

  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      footer={
        <>
          <button type="button" onClick={onCancel} className="px-3 py-1.5 text-xs rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
          <button
            type="button"
            disabled={loading || Boolean(error)}
            onClick={() => onPick(current.id, current.name)}
            className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 disabled:opacity-50"
          >
            Use &quot;{current.name}&quot;
          </button>
        </>
      }
    >
      <div className="space-y-2">
        {crumbs.length > 0 && (
          <div className="flex items-center gap-1 pb-2 text-xs text-[hsl(var(--muted-foreground))] border-b overflow-x-auto no-scrollbar">
            {crumbs.map((c, idx) => (
              <span key={c.id} className="flex items-center gap-1 shrink-0">
                {idx > 0 && <ChevronRight size={12} />}
                <button
                  type="button"
                  onClick={() => setFolderId(c.id)}
                  className={idx === crumbs.length - 1 ? "font-medium text-[hsl(var(--foreground))]" : "hover:underline"}
                >
                  {c.name}
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="divide-y min-h-[180px] max-h-[50vh] overflow-y-auto">
          {loading ? (
            <div className="flex justify-center py-10"><Loader2 size={18} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
          ) : error ? (
            <div className="py-8 px-4 text-center text-xs space-y-2 text-rose-600 dark:text-rose-400">
              <AlertTriangle size={20} className="mx-auto" />
              <p>{error}</p>
              <button type="button" onClick={() => setReloadTick((t) => t + 1)} className="px-3 py-1.5 rounded border hover:bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]">
                Retry
              </button>
            </div>
          ) : items.length === 0 ? (
            <p className="py-10 text-center text-xs text-[hsl(var(--muted-foreground))]">No subfolders here.</p>
          ) : (
            items.map((f) => (
              <button
                type="button"
                key={f.id}
                onClick={() => setFolderId(f.id)}
                className="w-full flex items-center gap-2.5 px-3 py-2.5 text-sm text-left hover:bg-[hsl(var(--accent))] rounded"
              >
                <Folder size={16} className="text-[hsl(var(--primary))] shrink-0" />
                <span className="truncate">{f.name}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}
