/**
 * GET  /api/user-categories — list custom non-owner account categories (Owner only)
 * POST /api/user-categories — create a custom category (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, toJson } from "@/lib/http";
import { parseCategoryDefaults, validateCategoryColor, validateCategoryName } from "@/lib/user-categories";

export const GET = route(async () => {
  await requireOwner();
  const categories = await prisma.userCategory.findMany({
    include: { _count: { select: { users: true } } },
    orderBy: [{ isSystem: "desc" }, { name: "asc" }],
  });
  return NextResponse.json(
    toJson({
      categories: categories.map(({ _count, ...c }) => ({ ...c, userCount: _count.users })),
    })
  );
});

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<Record<string, unknown>>(req);
  const { name, slug } = validateCategoryName(body.name);
  const color = validateCategoryColor(body.color);
  const description =
    body.description === undefined || body.description === null || body.description === ""
      ? null
      : typeof body.description === "string"
        ? body.description.trim().slice(0, 160)
        : (() => {
            throw badRequest("description must be a string");
          })();

  const existing = await prisma.userCategory.findUnique({ where: { slug } });
  if (existing) throw conflict(`Category "${name}" already exists`);

  const defaults = parseCategoryDefaults(body, true);
  let category;
  try {
    category = await prisma.$transaction(async (tx) => {
      const c = await tx.userCategory.create({
        data: {
          name,
          slug,
          color,
          description,
          isSystem: false,
          defaultCanWrite: defaults.defaultCanWrite ?? true,
          defaultCanDelete: defaults.defaultCanDelete ?? true,
          defaultCanShare: defaults.defaultCanShare ?? false,
          defaultCanAccessGD: defaults.defaultCanAccessGD ?? false,
          defaultCanAddGD: defaults.defaultCanAddGD ?? false,
          defaultQuotaBytes: defaults.defaultQuotaBytes ?? null,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: owner.id,
          action: "USER_CATEGORY_CREATED",
          details: { categoryId: c.id, name: c.name, slug: c.slug, color: c.color },
        },
      });
      return c;
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      throw conflict(`Category "${name}" already exists`);
    }
    throw err;
  }

  return NextResponse.json(toJson({ category: { ...category, userCount: 0 } }), { status: 201 });
});
