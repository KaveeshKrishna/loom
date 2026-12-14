/**
 * listing.ts — shared shapes for returning FileNodes to the browser.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { toJson } from "./http";
import type { UserScope } from "./scope";
import { parentOf } from "./fs-guard";

export const nodeInclude = {
  contentIdentity: { include: { thumbnail: true, preview: true } },
} satisfies Prisma.FileNodeInclude;

export type ListedNode = Prisma.FileNodeGetPayload<{ include: typeof nodeInclude }>;

/**
 * Serialize nodes for JSON and flag the ones whose thumbnail/preview is still
 * being generated in the background, so the UI can show a placeholder and
 * wait for the live update instead of a generic icon.
 */
export type SerializedNode = Record<string, unknown> & {
  id: string;
  relativePath: string;
  parentPath: string;
  processing: boolean;
  permissions?: {
    canEdit: boolean;
    canDelete: boolean;
    canShare: boolean;
    canDownload: boolean;
    canInspect: boolean;
  };
};

export async function serializeListed(nodes: ListedNode[], scope?: UserScope): Promise<SerializedNode[]> {
  const ids = nodes.filter((n) => n.type === "FILE" && !n.contentIdentity?.thumbnail).map((n) => n.id);
  let processing = new Set<string>();
  if (ids.length > 0) {
    const jobs = await prisma.scanJob.findMany({
      where: { type: "PROCESS_FILE", status: { in: ["PENDING", "RUNNING"] }, fileNodeId: { in: ids } },
      select: { fileNodeId: true },
    });
    processing = new Set(jobs.map((j) => j.fileNodeId!));
  }

  const serialized = toJson(nodes) as (Record<string, unknown> & {
    id: string;
    relativePath: string;
    parentPath: string;
    type: "FILE" | "DIRECTORY";
  })[];

  const out: SerializedNode[] = [];
  for (const n of serialized) {
    if (scope) {
      const vRel = scope.toVirtualChild(n.relativePath);
      if (vRel === null) continue;
      out.push({
        ...n,
        relativePath: vRel,
        parentPath: parentOf(vRel),
        processing: processing.has(n.id),
        permissions: scope.nodePermissions(n.relativePath, n.type),
      });
    } else {
      out.push({
        ...n,
        processing: processing.has(n.id),
      });
    }
  }
  return out;
}
