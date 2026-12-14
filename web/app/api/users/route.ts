/**
 * GET  /api/users — list users (Owner only)
 * POST /api/users { name, email, password, role } — create a user (Owner only).
 * Public sign-up is disabled; this is the only way new accounts are made.
 */
import { NextResponse } from "next/server";
import { hashPassword } from "better-auth/crypto";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, toJson } from "@/lib/http";
import { parseHomeRootPath, parseStorageQuotaBytes, USER_ADMIN_SELECT } from "@/lib/user-admin";
import { getScopedUsageMap } from "@/lib/quota";

export const GET = route(async () => {
  await requireOwner();
  const users = await prisma.user.findMany({
    select: USER_ADMIN_SELECT,
    orderBy: { createdAt: "asc" },
  });
  const usageMap = await getScopedUsageMap(users);
  return NextResponse.json(
    toJson({
      users: users.map((u) => ({
        ...u,
        usedBytes: (usageMap.get(u.id) ?? BigInt(0)).toString(),
      })),
    })
  );
});

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<Record<string, unknown>>(req);
  const { name, email, password, role } = body;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) throw badRequest("Name is required");
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email)) throw badRequest("A valid email is required");
  if (typeof password !== "string" || password.length < 8) throw badRequest("Password must be at least 8 characters");
  const normalizedEmail = email.trim().toLowerCase();

  const targetRole = role === undefined ? "FAMILY" : role === "OWNER" || role === "FAMILY" ? role : (() => { throw badRequest("Role must be OWNER or FAMILY"); })();
  const homeRootPath = await parseHomeRootPath(body.homeRootPath);
  const storageQuotaBytes = parseStorageQuotaBytes(body.storageQuotaBytes);
  const canWrite = body.canWrite === undefined ? true : Boolean(body.canWrite);
  const canDelete = body.canDelete === undefined ? true : Boolean(body.canDelete);
  // Scoped accounts default canShare=false unless explicitly enabled; Family defaults true.
  const canShare = body.canShare === undefined ? !homeRootPath : Boolean(body.canShare);

  if (targetRole === "OWNER" && (homeRootPath || storageQuotaBytes !== null || !canWrite || !canDelete || !canShare)) {
    throw badRequest("Owner accounts always have unrestricted root access and full permissions");
  }

  if (await prisma.user.findUnique({ where: { email: normalizedEmail } })) throw conflict("Email already in use");

  // Better Auth's own hashPassword, so its sign-in verification accepts it.
  const hash = await hashPassword(password);
  const user = await prisma.$transaction(async (tx) => {
    const u = await tx.user.create({
      data: {
        name: name.trim(),
        email: normalizedEmail,
        password: hash,
        role: targetRole,
        homeRootPath: targetRole === "OWNER" ? null : homeRootPath,
        storageQuotaBytes: targetRole === "OWNER" ? null : storageQuotaBytes,
        canWrite: targetRole === "OWNER" ? true : canWrite,
        canDelete: targetRole === "OWNER" ? true : canDelete,
        canShare: targetRole === "OWNER" ? true : canShare,
      },
      select: USER_ADMIN_SELECT,
    });
    await tx.account.create({
      data: { accountId: u.id, providerId: "credential", userId: u.id, password: hash },
    });
    await tx.auditLog.create({
      data: {
        userId: owner.id,
        action: "USER_CREATED",
        details: {
          targetEmail: normalizedEmail,
          role: u.role,
          scoped: !!u.homeRootPath,
          homeRootPath: u.homeRootPath,
          canWrite: u.canWrite,
          canDelete: u.canDelete,
          canShare: u.canShare,
          storageQuotaBytes: u.storageQuotaBytes?.toString() ?? null,
        },
      },
    });
    return u;
  });
  return NextResponse.json(toJson({ user: { ...user, usedBytes: "0" } }));
});
