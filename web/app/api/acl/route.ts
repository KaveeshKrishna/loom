/**
 * Owner-only management of Family users' folder rules.
 * GET    /api/acl?userId=
 * POST   /api/acl { userId, path, allow, id? }  — create/update (id = edit an existing rule)
 * DELETE /api/acl { id }
 * A rule on "" or "/" is the root rule and applies to everything.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound } from "@/lib/http";
import { normalizeAclPath } from "@/lib/acl";
import { publishScopeChange } from "@/lib/events";
import { isSameOrDescendant } from "@/lib/fs-guard";

export const GET = route(async (req) => {
  await requireOwner();
  const userId = req.nextUrl.searchParams.get("userId");
  const rules = await prisma.aclRule.findMany({
    where: userId ? { userId } : undefined,
    include: { user: { select: { id: true, name: true, email: true, homeRootPath: true } } },
    orderBy: [{ userId: "asc" }, { path: "asc" }],
  });
  return NextResponse.json({ rules });
});

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const { userId, path, allow, id } = await readJson<Record<string, unknown>>(req);
  if (typeof userId !== "string" || typeof path !== "string" || typeof allow !== "boolean") {
    throw badRequest("userId, path, and allow are required");
  }
  if (path.includes("..") || path.includes("\\")) throw badRequest("Invalid path");
  const target = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, homeRootPath: true } });
  if (!target) throw notFound("User not found");
  if (target.role === "OWNER") throw badRequest("Owner accounts ignore permission rules");
  const normalized = normalizeAclPath(path);
  if (target.homeRootPath) {
    const home = normalizeAclPath(target.homeRootPath);
    if (!isSameOrDescendant(normalized, home)) {
      throw badRequest(`Rule path must sit inside this user's scoped Home Root (${home})`);
    }
  }

  const rule = await prisma.$transaction(async (tx) => {
    if (typeof id === "string") {
      // Editing: remove the old rule so changing its path doesn't leave it behind.
      await tx.aclRule.deleteMany({ where: { id, userId } });
    }
    return tx.aclRule.upsert({
      where: { userId_path: { userId, path: normalized } },
      update: { allow },
      create: { userId, path: normalized, allow },
    });
  });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "ACL_CHANGED", details: { targetId: userId, path: normalized, allow } },
  });
  void publishScopeChange(userId);
  return NextResponse.json({ rule });
});

export const DELETE = route(async (req) => {
  const owner = await requireOwner();
  const { id } = await readJson<{ id?: string }>(req);
  if (typeof id !== "string") throw badRequest("id is required");
  const rule = await prisma.aclRule.findUnique({ where: { id } });
  if (!rule) throw notFound("Rule not found");
  await prisma.aclRule.delete({ where: { id } });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "ACL_REMOVED", details: { targetId: rule.userId, path: rule.path } },
  });
  void publishScopeChange(rule.userId);
  return NextResponse.json({ success: true });
});
