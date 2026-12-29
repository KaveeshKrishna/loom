"use client";

/**
 * HelpGuide — subtle contextual `?` guide opening a near-full-screen accessible
 * dialog scoped to the current page (desktop icon & mobile-safe trigger).
 */
import { useEffect, useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import { HelpCircle, Search, ChevronDown, ExternalLink } from "lucide-react";
import { Dialog } from "@/components/ui/Dialog";
import { resolveHelpGuideForPath, HELP_GUIDES } from "./helpContent";
import { cn } from "@/lib/utils";

export function HelpGuideDialog({
  open,
  onClose,
  guideId,
}: {
  open: boolean;
  onClose: () => void;
  guideId?: string;
}) {
  const pathname = usePathname() || "/files";
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const guide = useMemo(
    () => (guideId && HELP_GUIDES[guideId] ? HELP_GUIDES[guideId] : resolveHelpGuideForPath(pathname)),
    [guideId, pathname]
  );

  useEffect(() => {
    if (open) {
      setExpanded(new Set(guide.sections.slice(0, 2).map((s) => s.id)));
    } else {
      setQuery("");
    }
  }, [open, guide]);

  const toggleSection = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const filteredSections = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return guide.sections;
    return guide.sections
      .map((s) => ({
        ...s,
        entries: s.entries.filter(
          (e) =>
            e.term.toLowerCase().includes(q) ||
            e.summary.toLowerCase().includes(q) ||
            (e.badge ?? "").toLowerCase().includes(q)
        ),
      }))
      .filter((s) => s.entries.length > 0);
  }, [guide, query]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      full
      title={
        <span className="flex items-center gap-2">
          <HelpCircle size={18} className="text-[hsl(var(--primary))] shrink-0" />
          <span className="truncate">{guide.title}</span>
        </span>
      }
      footer={
        <div className="w-full flex flex-wrap items-center justify-between gap-2 text-xs">
          {guide.docPath ? (
            <a
              href={guide.docPath}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[hsl(var(--primary))] hover:underline"
            >
              View full documentation <ExternalLink size={12} />
            </a>
          ) : (
            <span />
          )}
          <button
            type="button"
            data-autofocus
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-[hsl(var(--primary))] text-white font-medium hover:opacity-90"
          >
            Close
          </button>
        </div>
      }
    >
      <div className="max-w-4xl mx-auto space-y-4">
        <p className="text-sm text-[hsl(var(--muted-foreground))]">{guide.subtitle}</p>

        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter terms, buttons, or settings…"
            className="w-full pl-9 pr-3 py-2 text-sm bg-[hsl(var(--accent))] border rounded-xl focus:outline-none focus:border-[hsl(var(--primary))]"
          />
        </div>

        <div className="space-y-3">
          {filteredSections.length === 0 ? (
            <p className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">No matching help entries.</p>
          ) : (
            filteredSections.map((sec) => {
              const isOpen = Boolean(query.trim()) || expanded.has(sec.id);
              return (
                <div
                  key={sec.id}
                  className="border rounded-xl bg-[hsl(var(--background))] overflow-hidden"
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleSection(sec.id)}
                    className="w-full px-4 py-3 text-left flex items-center justify-between gap-2 text-sm font-semibold hover:bg-[hsl(var(--accent)/0.5)]"
                  >
                    <span>{sec.title}</span>
                    <ChevronDown size={15} className={cn("text-[hsl(var(--muted-foreground))] transition-transform shrink-0", isOpen && "rotate-180")} />
                  </button>
                  {isOpen && (
                    <div className="divide-y border-t">
                      {sec.entries.map((entry) => (
                        <div key={entry.term} className="px-4 py-3 space-y-1 text-xs sm:text-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-[hsl(var(--foreground))]">{entry.term}</span>
                            {entry.badge && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))] font-medium">
                                {entry.badge}
                              </span>
                            )}
                          </div>
                          <p className="text-xs sm:text-[13px] text-[hsl(var(--muted-foreground))] leading-relaxed">{entry.summary}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </Dialog>
  );
}

/** Subtle inline trigger safe for narrow mobile sub-headers or desktop TopBar. */
export function HelpTriggerButton({
  className,
  label = "Page help",
  guideId,
}: {
  className?: string;
  label?: string;
  guideId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={label}
        aria-label={label}
        className={cn(
          "inline-flex items-center justify-center rounded-lg p-1.5 text-[hsl(var(--muted-foreground))] opacity-70 hover:opacity-100 hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] transition-all",
          className
        )}
      >
        <HelpCircle size={16} />
      </button>
      <HelpGuideDialog open={open} onClose={() => setOpen(false)} guideId={guideId} />
    </>
  );
}
