/**
 * GET /api/gdrive/accounts/:id/files/:fileId/serve?download=0|1&exportMime=...
 * Range-aware live streaming proxy to Google Drive v3 (`206 Partial Content`).
 * Enforces identical content-type / nosniff / sandboxing CSP hardening as `send-file.ts`.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { getDriveFile, resolveShortcutIfNeeded, streamDriveMedia } from "@/lib/gdrive/client";
import { contentDisposition } from "@/lib/send-file";
import { ensureExportExtension, exportOptionFor, isGoogleWorkspaceFile } from "@/lib/gdrive/names";
import { decryptLmencStream, isLmencName, LMENC_FIXED_PREFIX } from "@/lib/gdrive/e2e-file";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

function isSafeInline(type: string): boolean {
  if (type === "image/svg+xml") return false;
  if (type.startsWith("image/") || type.startsWith("video/") || type.startsWith("audio/")) return true;
  if (type === "application/pdf") return true;
  return false;
}

function isTextLike(type: string): boolean {
  return (
    type.startsWith("text/") ||
    type === "application/json" ||
    type === "application/xml" ||
    type === "application/javascript" ||
    type === "application/x-sh" ||
    type === "application/x-yaml"
  );
}

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const isDownload = req.nextUrl.searchParams.get("download") === "1";
  const access = await requireDrivePerm(user, id, isDownload ? "download" : "view");
  await assertInsideDriveRoot(access, fileId);

  const raw = await getDriveFile(id, fileId);
  const file = await resolveShortcutIfNeeded(id, raw);
  if (access.rootFolderId && file.id !== raw.id) {
    await assertInsideDriveRoot(access, file.id);
  }

  const isWorkspace = isGoogleWorkspaceFile(file.mimeType);
  const requestedExport = req.nextUrl.searchParams.get("exportMime");
  const exportOpt = isWorkspace ? exportOptionFor(file.mimeType, requestedExport || (isDownload ? undefined : "application/pdf")) : null;

  // Transparently decrypt Loom `LMENC01` (.lmenc) files when requested through Loom.
  const isEncryptedLmenc = !exportOpt && isLmencName(file.name) && req.nextUrl.searchParams.get("raw") !== "1";
  if (isEncryptedLmenc) {
    const ctrl = new AbortController();
    req.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
    const upstream = await streamDriveMedia(id, file.id, { signal: ctrl.signal });
    if (!upstream.ok || !upstream.body) {
      return NextResponse.json({ error: "Could not read encrypted file from Google Drive" }, { status: 502 });
    }
    const { parseLmencHeaderPrefix } = await import("@/lib/gdrive/e2e-file");
    const reader = upstream.body.getReader();
    let head: Buffer = Buffer.alloc(0);
    let parsedMeta = null;
    while (!parsedMeta) {
      const { done, value } = await reader.read();
      if (value && value.byteLength > 0) head = head.length ? Buffer.concat([head, Buffer.from(value)]) : Buffer.from(value);
      if (head.length >= LMENC_FIXED_PREFIX) {
        try {
          parsedMeta = parseLmencHeaderPrefix(head);
        } catch {
          return NextResponse.json({ error: "Unable to decrypt this .lmenc file (wrong key or corrupted header)." }, { status: 422 });
        }
      }
      if (done) break;
    }
    if (!parsedMeta) {
      return NextResponse.json({ error: "Invalid or truncated .lmenc file." }, { status: 422 });
    }
    const rebuilt = new ReadableStream<Uint8Array>({
      start(c) {
        if (head.length > 0) c.enqueue(head);
      },
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) {
          c.close();
          return;
        }
        if (value) c.enqueue(value);
      },
      cancel(r) {
        void reader.cancel(r);
      },
    });
    const plainStream = decryptLmencStream(rebuilt);
    const outName = parsedMeta.header.name;
    const outMime = parsedMeta.header.mimeType || "application/octet-stream";
    let disp: "inline" | "attachment" = isDownload ? "attachment" : "inline";
    let ct = outMime;
    if (disp === "inline" && !isSafeInline(outMime)) {
      if (isTextLike(outMime)) ct = "text/plain; charset=utf-8";
      else disp = "attachment";
    }
    if (disp === "attachment" && isDownload) ct = "application/octet-stream";
    return new Response(plainStream, {
      status: 200,
      headers: {
        "Content-Type": ct,
        "Content-Length": String(parsedMeta.header.rawSize),
        "Content-Disposition": contentDisposition(disp, outName),
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "private, no-store",
        "X-Loom-Encrypted": "lmenc01",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      },
    });
  }

  const filename = exportOpt ? ensureExportExtension(file.name, exportOpt.ext) : file.name;
  const detected = exportOpt?.mimeType ?? file.mimeType ?? "application/octet-stream";

  let contentType = detected;
  let disposition: "inline" | "attachment" = isDownload ? "attachment" : "inline";
  if (disposition === "inline" && !isSafeInline(detected)) {
    if (isTextLike(detected)) contentType = "text/plain; charset=utf-8";
    else disposition = "attachment";
  }
  if (disposition === "attachment" && isDownload) contentType = "application/octet-stream";

  const ctrl = new AbortController();
  req.signal.addEventListener("abort", () => ctrl.abort(), { once: true });

  const range = exportOpt ? null : req.headers.get("range");
  const upstream = await streamDriveMedia(id, file.id, { range, exportMime: exportOpt?.mimeType ?? null, signal: ctrl.signal });
  if (!upstream.ok && upstream.status !== 206) {
    const errText = await upstream.text().catch(() => "");
    if (exportOpt && /too large|exportSizeLimitExceeded/i.test(errText)) {
      return NextResponse.json(
        { error: "Google Drive cannot export files larger than 10 MB. Open this file in Google Drive instead." },
        { status: 413 }
      );
    }
    return NextResponse.json({ error: "Could not stream file from Google Drive" }, { status: upstream.status === 404 ? 404 : 502 });
  }

  if (isDownload) {
    void prisma.auditLog
      .create({ data: { userId: user.id, action: "GDRIVE_DOWNLOAD", details: { driveAccountId: id, fileId: file.id, name: filename } } })
      .catch(() => {});
  }

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Disposition": contentDisposition(disposition, filename),
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, no-store",
  };
  if (!exportOpt) {
    headers["Accept-Ranges"] = "bytes";
    const cl = upstream.headers.get("content-length");
    const cr = upstream.headers.get("content-range");
    if (cl) headers["Content-Length"] = cl;
    if (cr) headers["Content-Range"] = cr;
  }
  if (detected !== "application/pdf") {
    headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
  }

  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
});
