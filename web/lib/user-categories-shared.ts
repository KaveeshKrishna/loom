/**
 * user-categories-shared.ts — client-safe category colors and badge classes.
 */

export const CATEGORY_COLORS = ["slate", "indigo", "emerald", "amber", "rose", "violet", "sky"] as const;
export type CategoryColor = (typeof CATEGORY_COLORS)[number];

export const CATEGORY_BADGE_CLASSES: Record<CategoryColor, string> = {
  slate: "bg-slate-500/12 text-slate-700 dark:text-slate-300",
  indigo: "bg-indigo-500/12 text-indigo-600 dark:text-indigo-400",
  emerald: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
  amber: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
  rose: "bg-rose-500/12 text-rose-600 dark:text-rose-400",
  violet: "bg-violet-500/12 text-violet-600 dark:text-violet-400",
  sky: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
};
