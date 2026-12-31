/**
 * POST /api/gdrive/accounts/refresh-all — politely refresh live Google Drive
 * storageQuota for all connected, non-scoped Drive accounts accessible to caller.
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { listAccessibleDriveAccess } from "@/lib/gdrive/permissions";
import { refreshDriveQuota } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

const CONCURRENCY = 5;

export const POST = route(async () => {
  const user = await requireUser();
  const accessible = await listAccessibleDriveAccess(user);
  const targets = accessible.filter(
    (a) => a.account.status === "CONNECTED" && !a.rootFolderId
  );

  let refreshed = 0;
  let failed = 0;
  let idx = 0;
  const errors: { id: string; label: string; error: string }[] = [];

  const worker = async () => {
    while (idx < targets.length) {
      const cur = targets[idx++];
      try {
        await refreshDriveQuota(cur.account.id);
        refreshed++;
      } catch (e) {
        failed++;
        if (errors.length < 10) {
          errors.push({
            id: cur.account.id,
            label: cur.account.label,
            error: (e as Error)?.message ?? "Refresh failed",
          });
        }
      }
    }
  };

  if (targets.length > 0) {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  }
  if (refreshed > 0) {
    void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  }
  return NextResponse.json({ total: targets.length, refreshed, failed, errors });
});
