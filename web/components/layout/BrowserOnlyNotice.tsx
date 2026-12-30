import { ExternalLink, Shield } from "lucide-react";

interface BrowserOnlyNoticeProps {
  feature: string;
  targetPath: string;
}

export function BrowserOnlyNotice({ feature, targetPath }: BrowserOnlyNoticeProps) {
  const base = process.env.BETTER_AUTH_URL?.replace(/\/+$/, "") ?? "";
  const fullUrl = base ? `${base}${targetPath}` : targetPath;

  return (
    <div className="mx-auto max-w-lg px-6 py-16">
      <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 text-center shadow-sm">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))]">
          <Shield size={22} />
        </div>
        <h1 className="text-lg font-semibold">Open {feature} in a web browser</h1>
        <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">
          You&apos;re signed in through a paired Loom app session. For security, {feature.toLowerCase()} require
          signing in directly in a web browser with your email and password &mdash; app tokens can&apos;t modify
          backups, devices, users, or admin settings.
        </p>
        {base && (
          <a
            href={fullUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-5 inline-flex items-center justify-center gap-2 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
          >
            <ExternalLink size={15} />
            Open {fullUrl.replace(/^https?:\/\//, "")}
          </a>
        )}
        <p className="mt-3 text-xs text-[hsl(var(--muted-foreground))]">
          Your regular files, Google Drive browsing, uploads, and downloads continue working normally here.
        </p>
      </div>
    </div>
  );
}
