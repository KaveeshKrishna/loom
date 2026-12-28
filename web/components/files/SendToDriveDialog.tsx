"use client";

import { useEffect, useState } from "react";
import { CloudUpload, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "@/components/ui/Toaster";
import { DriveFolderPicker } from "@/components/gdrive/DriveFolderPicker";

interface DriveOpt {
  id: string;
  label: string;
  color: string;
  status: string;
  canUpload: boolean;
  canTransfer: boolean;
}

export function SendToDriveDialog({
  localPaths,
  allowMove,
  onClose,
}: {
  localPaths: string[];
  allowMove: boolean;
  onClose: () => void;
}) {
  const [drives, setDrives] = useState<DriveOpt[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"copy" | "move">("copy");
  const [picking, setPicking] = useState<DriveOpt | null>(null);

  useEffect(() => {
    fetch("/api/gdrive/status")
      .then((r) => (r.ok ? r.json() : { accounts: [] }))
      .then((d) => setDrives((d.accounts ?? []).filter((a: DriveOpt) => a.status === "CONNECTED" && a.canUpload && a.canTransfer)))
      .finally(() => setLoading(false));
  }, []);

  const start = async (drive: DriveOpt, folderId: string) => {
    const res = await fetch("/api/gdrive/transfers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        direction: "local_to_drive",
        mode,
        localPaths,
        destDriveAccountId: drive.id,
        destFolderId: folderId,
      }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(d.error ?? "Transfer failed to start");
    else toast.success(`${mode === "move" ? "Move" : "Copy"} to "${drive.label}" started in background`);
    setPicking(null);
    onClose();
  };

  if (picking) {
    return (
      <DriveFolderPicker
        accountId={picking.id}
        title={`${mode === "move" ? "Move" : "Copy"} to ${picking.label}`}
        onCancel={() => setPicking(null)}
        onPick={(fid) => start(picking, fid)}
      />
    );
  }

  return (
    <div className="fixed inset-0 z-[105] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-[hsl(var(--card))] border rounded-2xl p-5 w-full max-w-sm space-y-3 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Send {localPaths.length} item{localPaths.length === 1 ? "" : "s"} to Google Drive</h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-[hsl(var(--accent))]"><X size={16} /></button>
        </div>
        <div className="flex gap-1.5">
          <button
            onClick={() => setMode("copy")}
            className={cn("flex-1 py-1.5 text-xs rounded-lg border font-medium", mode === "copy" ? "bg-[hsl(var(--primary))] text-white border-[hsl(var(--primary))]" : "hover:bg-[hsl(var(--accent))]")}
          >
            Copy
          </button>
          {allowMove && (
            <button
              onClick={() => setMode("move")}
              className={cn("flex-1 py-1.5 text-xs rounded-lg border font-medium", mode === "move" ? "bg-[hsl(var(--primary))] text-white border-[hsl(var(--primary))]" : "hover:bg-[hsl(var(--accent))]")}
            >
              Move (local → Trash after verify)
            </button>
          )}
        </div>
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
        ) : drives.length === 0 ? (
          <p className="py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">No writable Google Drives with transfer permission are available.</p>
        ) : (
          <div className="space-y-1.5 max-h-60 overflow-y-auto">
            {drives.map((d) => (
              <button
                key={d.id}
                onClick={() => setPicking(d)}
                className="w-full flex items-center gap-2.5 px-3 py-2.5 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))]"
              >
                <CloudUpload size={15} className="text-sky-500 shrink-0" />
                <span className="truncate">{d.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
