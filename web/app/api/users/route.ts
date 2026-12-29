/**
 * GET  /api/users — list users (Owner only)
 * POST /api/users { name, email, password, role } — create a user (Owner only).
 * Public sign-up is disabled; this is the only way new accounts are made.
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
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
  const parseBool = (val: unknown, name: string, fallback: boolean): boolean => {
    if (val === undefined) return fallback;
    if (typeof val !== "boolean") throw badRequest(`${name} must be boolean`);
    return val;
  };
  const canWrite = parseBool(body.canWrite, "canWrite", true);
  const canDelete = parseBool(body.canDelete, "canDelete", true);
  // Scoped accounts default canShare=false unless explicitly enabled; Family defaults true.
  const canShare = parseBool(body.canShare, "canShare", !homeRootPath);
  // Google Drive permissions are strictly OFF by default for every non-owner account.
  const canAccessGoogleDrive = parseBool(body.canAccessGoogleDrive, "canAccessGoogleDrive", false);
  const canAddGoogleDrive = parseBool(body.canAddGoogleDrive, "canAddGoogleDrive", false);
  let categoryId: string | null = null;
  if (body.categoryId !== undefined && body.categoryId !== null && body.categoryId !== "") {
    if (typeof body.categoryId !== "string") throw badRequest("Invalid categoryId");
    const cat = await prisma.userCategory.findUnique({ where: { id: body.categoryId }, select: { id: true } });
    if (!cat) throw badRequest("Selected category does not exist");
    categoryId = cat.id;
  }

  if (targetRole === "OWNER" && (homeRootPath || storageQuotaBytes !== null || !canWrite || !canDelete || !canShare)) {
    throw badRequest("Owner accounts always have unrestricted root access and full permissions");
  }

  if (await prisma.user.findUnique({ where: { email: normalizedEmail } })) throw conflict("Email already in use");

  // Better Auth's own hashPassword, so its sign-in verification accepts it.
  const hash = await hashPassword(password);
  let user;
  try {
    user = await prisma.$transaction(async (tx) => {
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
          canAccessGoogleDrive: targetRole === "OWNER" ? true : canAccessGoogleDrive || canAddGoogleDrive,
          canAddGoogleDrive: targetRole === "OWNER" ? true : canAddGoogleDrive,
          categoryId: targetRole === "OWNER" ? null : categoryId,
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
            categoryId: u.categoryId,
            scoped: !!u.homeRootPath,
            homeRootPath: u.homeRootPath,
            canWrite: u.canWrite,
            canDelete: u.canDelete,
            canShare: u.canShare,
            canAccessGoogleDrive: u.canAccessGoogleDrive,
            canAddGoogleDrive: u.canAddGoogleDrive,
            storageQuotaBytes: u.storageQuotaBytes?.toString() ?? null,
          },
        },
      });
      return u;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw conflict("Email already in use");
    }
    throw err;
  }
  return NextResponse.json(toJson({ user: { ...user, usedBytes: "0" } }));
});
