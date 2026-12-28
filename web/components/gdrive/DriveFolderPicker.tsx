"use client";

import { useEffect, useState } from "react";
import { Folder, Loader2, ChevronRight, X } from "lucide-react";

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
  const [folderId, setFolderId] = useState("root");
  const [crumbs, setCrumbs] = useState<{ id: string; name: string }[]>([{ id: "root", name: "My Drive" }]);
  const [items, setItems] = useState<FolderRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetch(`/api/gdrive/accounts/${accountId}/files?section=my-drive&folderId=${encodeURIComponent(folderId)}&type=folders`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => {
        if (!alive) return;
        setItems((d.items ?? []).filter((i: FolderRow) => i.type === "DIRECTORY"));
        if (Array.isArray(d.breadcrumbs) && d.breadcrumbs.length > 0) setCrumbs(d.breadcrumbs);
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [accountId, folderId]);

  const current = crumbs[crumbs.length - 1] ?? { id: folderId, name: "Folder" };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="bg-[hsl(var(--card))] border rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col max-h-[80vh]">
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h3 className="text-sm font-semibold">{title}</h3>
          <button onClick={onCancel} className="p-1 rounded hover:bg-[hsl(var(--accent))]" aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="flex items-center gap-1 px-4 py-2 text-xs text-[hsl(var(--muted-foreground))] border-b overflow-x-auto no-scrollbar">
          {crumbs.map((c, idx) => (
            <span key={c.id} className="flex items-center gap-1 shrink-0">
              {idx > 0 && <ChevronRight size={12} />}
              <button onClick={() => setFolderId(c.id)} className={idx === crumbs.length - 1 ? "font-medium text-[hsl(var(--foreground))]" : "hover:underline"}>
                {c.name}
              </button>
            </span>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto divide-y min-h-[180px]">
          {loading ? (
            <div className="flex justify-center py-10"><Loader2 size={18} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
          ) : items.length === 0 ? (
            <p className="py-10 text-center text-xs text-[hsl(var(--muted-foreground))]">No subfolders here.</p>
          ) : (
            items.map((f) => (
              <button
                key={f.id}
                onClick={() => setFolderId(f.id)}
                className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-left hover:bg-[hsl(var(--accent))]"
              >
                <Folder size={16} className="text-[hsl(var(--primary))] shrink-0" />
                <span className="truncate">{f.name}</span>
              </button>
            ))
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t">
          <button onClick={onCancel} className="px-3 py-1.5 text-xs rounded-lg hover:bg-[hsl(var(--accent))]">Cancel</button>
          <button onClick={() => onPick(current.id, current.name)} className="px-3 py-1.5 text-xs font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90">
            Use &quot;{current.name}&quot;
          </button>
        </div>
      </div>
    </div>
  );
}
