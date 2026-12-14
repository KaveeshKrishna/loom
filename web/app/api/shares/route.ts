/**
 * GET  /api/shares?fileNodeId=   — links for one item (yours; the Owner sees everyone's)
 * GET  /api/shares               — your links (Owner: add ?all=1 for everyone's)
 * POST /api/shares { fileNodeId, expiresInDays?, password?, allowDownload? } — create a link
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, requireBrowserUser, readJson, badRequest, forbidden, notFound, HttpError } from "@/lib/http";
import { getUserScope, type UserScope } from "@/lib/scope";
import { baseName } from "@/lib/fs-guard";
import { isSharingEnabled, newToken, hashToken, encryptToken, decryptToken, hashSharePassword, shareUrl } from "@/lib/shares";

type LinkRow = Awaited<ReturnType<typeof listQuery>>[number];

function listQuery(where: object) {
  return prisma.shareLink.findMany({
    where,
    include: {
      fileNode: {
        select: {
          id: true,
          name: true,
          relativePath: true,
          type: true,
          inTrash: true,
          trashItem: { select: { originalPath: true } },
        },
      },
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
}

function effectiveLinkPath(l: LinkRow): string {
  return l.fileNode.inTrash ? (l.fileNode.trashItem?.originalPath ?? l.fileNode.relativePath) : l.fileNode.relativePath;
}

function serializeLink(l: LinkRow, scope: UserScope) {
  const token = decryptToken(l.tokenEnc);
  const now = new Date();
  const effPath = effectiveLinkPath(l);
  const rel = scope.isOwner ? effPath : (scope.toVirtualChild(effPath) ?? baseName(effPath));
  return {
    id: l.id,
    url: token ? shareUrl(token) : null,
    fileNode: { id: l.fileNode.id, name: l.fileNode.name, relativePath: rel, type: l.fileNode.type, inTrash: l.fileNode.inTrash },
    createdBy: l.createdBy,
    hasPassword: !!l.passwordHash,
    allowDownload: l.allowDownload,
    expiresAt: l.expiresAt,
    revokedAt: l.revokedAt,
    createdAt: l.createdAt,
    lastAccessedAt: l.lastAccessedAt,
    accessCount: l.accessCount,
    active:
      !l.revokedAt &&
      (!l.expiresAt || l.expiresAt > now) &&
      !l.fileNode.inTrash &&
      (scope.isOwner || scope.canShare),
  };
}

export const GET = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const sp = req.nextUrl.searchParams;
  const fileNodeId = sp.get("fileNodeId");
  const everyone = user.role === "OWNER" && (sp.get("all") === "1" || !!fileNodeId);
  const where = {
    ...(fileNodeId ? { fileNodeId } : {}),
    ...(everyone ? {} : { createdById: user.id }),
  };
  const links = await listQuery(where);
  const visible = scope.isOwner
    ? links
    : links.filter((l) => {
        const eff = effectiveLinkPath(l);
        return scope.toVirtualChild(eff) !== null && scope.canReadTree(eff);
      });
  return NextResponse.json(
    {
      enabled: await isSharingEnabled(),
      canViewAll: user.role === "OWNER",
      canShare: scope.canShare,
      links: visible.map((l) => serializeLink(l, scope)),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});

export const POST = route(async (req) => {
  // Public links are created from a browser session, not with an app's token.
  const user = await requireBrowserUser();
  const scope = await getUserScope(user);
  if (!scope.canShare) throw forbidden("Creating share links is disabled for your account");
  if (!(await isSharingEnabled())) throw new HttpError(403, "Share links are turned off. The Owner can enable them in Settings → Sharing.");
  const body = await readJson<{ fileNodeId?: string; expiresInDays?: unknown; password?: unknown; allowDownload?: unknown }>(req);
  if (typeof body.fileNodeId !== "string") throw badRequest("fileNodeId is required");
  const node = await prisma.fileNode.findUnique({ where: { id: body.fileNodeId } });
  if (!node || node.inTrash) throw notFound();
  if (!scope.canShareTree(node.relativePath)) {
    throw forbidden("You can only share items you (and everything inside them) can access");
  }

  let expiresAt: Date | null = null;
  if (body.expiresInDays != null && body.expiresInDays !== "") {
    const days = Number(body.expiresInDays);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) throw badRequest("Invalid expiry");
    expiresAt = new Date(Date.now() + days * 86_400_000);
  }
  let passwordHash: string | null = null;
  if (typeof body.password === "string" && body.password.length > 0) {
    if (body.password.length < 4 || body.password.length > 200) throw badRequest("Password must be 4–200 characters");
    passwordHash = await hashSharePassword(body.password);
  }

  const token = newToken();
  const link = await prisma.shareLink.create({
    data: {
      tokenHash: hashToken(token),
      tokenEnc: encryptToken(token),
      fileNodeId: node.id,
      createdById: user.id,
      passwordHash,
      expiresAt,
      allowDownload: body.allowDownload !== false,
    },
  });
  await prisma.auditLog.create({
    data: { userId: user.id, action: "SHARE_CREATED", details: { path: node.relativePath, linkId: link.id, expiresAt, password: !!passwordHash } },
  });
  const [row] = await listQuery({ id: link.id });
  return NextResponse.json({ link: { ...serializeLink(row, scope), url: shareUrl(token) } }, { status: 201 });
});
