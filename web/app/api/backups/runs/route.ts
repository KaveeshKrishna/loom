/**
 * GET /api/backups/runs — list recent backup/restore/maintenance runs (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  await requireOwner();
  const runs = await prisma.backupRun.findMany({
    include: {
      repository: { select: { id: true, name: true } },
      policy: { select: { id: true, name: true } },
      snapshot: { select: { id: true, status: true, createdAt: true, fileCount: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  const scrubbed = runs.map((r) => {
    const payload = r.payload && typeof r.payload === "object" ? { ...(r.payload as Record<string, unknown>) } : {};
    delete payload.passphrase;
    delete payload.passphraseEnc;
    return { ...r, payload };
  });
  return NextResponse.json(toJson({ runs: scrubbed }));
});
