/**
 * user-categories.ts — customizable account titles/categories (e.g. Family, Friends, Work).
 *
 * Security boundary: `User.role` remains strictly OWNER | FAMILY. Categories are
 * purely organizational labels plus optional initial permission presets applied
 * when the Owner creates a user. Reserved names ("owner", "admin", "administrator",
 * "superuser", "root") are forbidden so no non-owner account can look like an Owner.
 * Adding a user to a category NEVER grants Google Drive account access automatically.
 */

import { badRequest } from "./http-errors";
import { parseStorageQuotaBytes } from "./user-admin";

export const CATEGORY_COLORS = ["slate", "indigo", "emerald", "amber", "rose", "violet", "sky"] as const;
export type CategoryColor = (typeof CATEGORY_COLORS)[number];

const RESERVED_SLUGS = new Set([
  "owner",
  "owners",
  "admin",
  "admins",
  "administrator",
  "administrators",
  "superuser",
  "root",
  "system",
]);

export function slugifyCategory(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function validateCategoryName(raw: unknown): { name: string; slug: string } {
  if (typeof raw !== "string") throw badRequest("Category name is required");
  const name = raw.trim().replace(/\s+/g, " ");
  if (!name || name.length > 40) throw badRequest("Category name must be 1–40 characters");
  const slug = slugifyCategory(name);
  if (!slug) throw badRequest("Category name must contain letters or numbers");
  if (RESERVED_SLUGS.has(slug)) {
    throw badRequest(`"${name}" is reserved and cannot be used as a custom category name`);
  }
  return { name, slug };
}

export function validateCategoryColor(raw: unknown): CategoryColor {
  if (raw === undefined || raw === null || raw === "") return "slate";
  if (typeof raw === "string" && (CATEGORY_COLORS as readonly string[]).includes(raw)) {
    return raw as CategoryColor;
  }
  throw badRequest(`Color must be one of: ${CATEGORY_COLORS.join(", ")}`);
}

export function parseCategoryDefaults(body: Record<string, unknown>, isCreate: boolean) {
  const out: {
    defaultCanWrite?: boolean;
    defaultCanDelete?: boolean;
    defaultCanShare?: boolean;
    defaultCanAccessGD?: boolean;
    defaultCanAddGD?: boolean;
    defaultQuotaBytes?: bigint | null;
  } = {};

  const boolField = (key: keyof typeof out, fallback: boolean) => {
    const val = body[key];
    if (val === undefined) {
      if (isCreate) (out as Record<string, unknown>)[key] = fallback;
      return;
    }
    if (typeof val !== "boolean") throw badRequest(`${key} must be a boolean`);
    (out as Record<string, unknown>)[key] = val;
  };

  boolField("defaultCanWrite", true);
  boolField("defaultCanDelete", true);
  boolField("defaultCanShare", false);
  // Google Drive permissions strictly default to false on every category.
  boolField("defaultCanAccessGD", false);
  boolField("defaultCanAddGD", false);

  if (body.defaultQuotaBytes !== undefined) {
    out.defaultQuotaBytes = parseStorageQuotaBytes(body.defaultQuotaBytes);
  }
  return out;
}

export const CATEGORY_BADGE_CLASSES: Record<CategoryColor, string> = {
  slate: "bg-slate-500/12 text-slate-700 dark:text-slate-300",
  indigo: "bg-indigo-500/12 text-indigo-600 dark:text-indigo-400",
  emerald: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
  amber: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
  rose: "bg-rose-500/12 text-rose-600 dark:text-rose-400",
  violet: "bg-violet-500/12 text-violet-600 dark:text-violet-400",
  sky: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
};
