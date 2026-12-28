/**
 * PATCH  /api/user-categories/:id — edit a category (Owner only)
 * DELETE /api/user-categories/:id — delete a non-system category (Owner only; users reset to null/Family)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound, toJson } from "@/lib/http";
import { parseCategoryDefaults, validateCategoryColor, validateCategoryName } from "@/lib/user-categories";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.userCategory.findUnique({ where: { id } });
  if (!existing) throw notFound("Category not found");

  const body = await readJson<Record<string, unknown>>(req);
  const data: Record<string, unknown> = {};

  if (body.name !== undefined) {
    const { name, slug } = validateCategoryName(body.name);
    if (existing.isSystem && slug !== existing.slug) {
      throw badRequest("The default system category cannot be renamed");
    }
    if (slug !== existing.slug) {
      const dupe = await prisma.userCategory.findUnique({ where: { slug } });
      if (dupe && dupe.id !== id) throw conflict(`Category "${name}" already exists`);
    }
    data.name = name;
    data.slug = slug;
  }
  if (body.color !== undefined) data.color = validateCategoryColor(body.color);
  if (body.description !== undefined) {
    data.description =
      body.description === null || body.description === ""
        ? null
        : typeof body.description === "string"
          ? body.description.trim().slice(0, 160)
          : (() => {
              throw badRequest("description must be a string");
            })();
  }
  Object.assign(data, parseCategoryDefaults(body, false));

  const category = await prisma.$transaction(async (tx) => {
    const c = await tx.userCategory.update({
      where: { id },
      data,
      include: { _count: { select: { users: true } } },
    });
    await tx.auditLog.create({
      data: {
        userId: owner.id,
        action: "USER_CATEGORY_UPDATED",
        details: { categoryId: c.id, changed: Object.keys(data) },
      },
    });
    return c;
  });

  const { _count, ...rest } = category;
  return NextResponse.json(toJson({ category: { ...rest, userCount: _count.users } }));
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.userCategory.findUnique({ where: { id } });
  if (!existing) throw notFound("Category not found");
  if (existing.isSystem) throw badRequest("The default system category cannot be deleted");

  await prisma.$transaction([
    prisma.user.updateMany({ where: { categoryId: id }, data: { categoryId: null } }),
    prisma.userCategory.delete({ where: { id } }),
    prisma.auditLog.create({
      data: {
        userId: owner.id,
        action: "USER_CATEGORY_DELETED",
        details: { categoryId: id, name: existing.name },
      },
    }),
  ]);
  return NextResponse.json({ success: true });
});
