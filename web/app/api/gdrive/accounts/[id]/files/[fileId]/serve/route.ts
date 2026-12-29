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
import {
  decryptLmencRangeStream,
  isLmencName,
  LMENC_ALIGNED_HEADER_BYTES,
  LMENC_FIXED_PREFIX,
  lmencEncryptedSpan,
  parseLmencHeaderPrefix,
} from "@/lib/gdrive/e2e-file";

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

  // Transparently decrypt Loom `LMENC01` (.lmenc) files when requested through Loom (supports Range 206 seeking!).
  const isEncryptedLmenc = !exportOpt && isLmencName(file.name) && req.nextUrl.searchParams.get("raw") !== "1";
  if (isEncryptedLmenc) {
    const ctrl = new AbortController();
    req.signal.addEventListener("abort", () => ctrl.abort(), { once: true });

    // Read only the header prefix via Range first (constant <= 256 KiB instead of fetching the whole file twice).
    const hdrRes = await streamDriveMedia(id, file.id, {
      range: `bytes=0-${LMENC_ALIGNED_HEADER_BYTES - 1}`,
      signal: ctrl.signal,
    });
    if (hdrRes.status === 404 || hdrRes.status === 403) {
      return NextResponse.json({ error: hdrRes.status === 404 ? "File not found on Google Drive" : "Access denied by Google Drive" }, { status: hdrRes.status });
    }
    if (!hdrRes.ok && hdrRes.status !== 206) {
      return NextResponse.json({ error: "Could not read encrypted file header from Google Drive" }, { status: 502 });
    }
    const headBuf = Buffer.from(await hdrRes.arrayBuffer());
    let parsedMeta = null;
    if (headBuf.length >= LMENC_FIXED_PREFIX) {
      try {
        parsedMeta = parseLmencHeaderPrefix(headBuf);
      } catch {
        return NextResponse.json({ error: "Unable to decrypt this .lmenc file (wrong key or corrupted header)." }, { status: 422 });
      }
    }
    if (!parsedMeta) {
      return NextResponse.json({ error: "Invalid or truncated .lmenc file." }, { status: 422 });
    }

    const outName = parsedMeta.header.name;
    const rawSize = parsedMeta.header.rawSize;
    const outMime = parsedMeta.header.mimeType || "application/octet-stream";
    let disp: "inline" | "attachment" = isDownload ? "attachment" : "inline";
    let ct = outMime;
    if (disp === "inline" && !isSafeInline(outMime)) {
      if (isTextLike(outMime)) ct = "text/plain; charset=utf-8";
      else disp = "attachment";
    }
    if (disp === "attachment") ct = "application/octet-stream";

    if (isDownload) {
      void prisma.auditLog
        .create({ data: { userId: user.id, action: "GDRIVE_DOWNLOAD", details: { driveAccountId: id, fileId: file.id, name: outName, encrypted: true } } })
        .catch(() => {});
    }

    const encEtag = `"lmenc-${file.id}-${file.modifiedTime ?? "0"}-${file.size ?? "0"}"`;
    const baseHeaders: Record<string, string> = {
      "Content-Type": ct,
      "Accept-Ranges": "bytes",
      "ETag": encEtag,
      "Content-Disposition": contentDisposition(disp, outName),
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, no-store",
      "X-Loom-Encrypted": "lmenc01",
      ...(outMime !== "application/pdf" || disp === "attachment"
        ? { "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox" }
        : {}),
    };

    const rangeHdr = req.headers.get("range");
    if (rawSize === 0) {
      if (rangeHdr) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */0", ETag: encEtag } });
      return new Response(new Uint8Array(0), { status: 200, headers: { ...baseHeaders, "Content-Length": "0" } });
    }

    if (rangeHdr) {
      const ifRange = req.headers.get("if-range");
      const rangeAllowed = !ifRange || ifRange === encEtag;
      const m = rangeAllowed ? /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim()) : null;
      if (m && (m[1] !== "" || m[2] !== "")) {
        const start = m[1] === "" ? Math.max(0, rawSize - Number(m[2])) : Number(m[1]);
        const end = m[1] === "" || m[2] === "" ? rawSize - 1 : Math.min(rawSize - 1, Number(m[2]));
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= rawSize) {
          return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${rawSize}` } });
        }
        const span = lmencEncryptedSpan(
          { dataOffset: parsedMeta.dataOffset, rawSize, blockSize: parsedMeta.header.blockSize },
          start,
          end
        );
        const upstream = await streamDriveMedia(id, file.id, {
          range: `bytes=${span.encStart}-${span.encEnd}`,
          signal: ctrl.signal,
        });
        if ((!upstream.ok && upstream.status !== 206) || !upstream.body) {
          return NextResponse.json({ error: "Could not stream encrypted file range from Google Drive" }, { status: 502 });
        }
        const sliced = decryptLmencRangeStream(
          upstream.body,
          parsedMeta.key,
          parsedMeta.header.blockSize,
          span.firstBlock,
          start,
          end
        );
        return new Response(sliced, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Length": String(end - start + 1),
            "Content-Range": `bytes ${start}-${end}/${rawSize}`,
          },
        });
      }
    }

    // Single-pass stream for full 200 OK encrypted downloads (no redundant second GET).
    const firstRangeStart = Math.min(rawSize - 1, 0);
    const fullSpan = lmencEncryptedSpan(
      { dataOffset: parsedMeta.dataOffset, rawSize, blockSize: parsedMeta.header.blockSize },
      firstRangeStart,
      rawSize - 1
    );
    const upstream = await streamDriveMedia(id, file.id, {
      range: `bytes=${fullSpan.encStart}-${fullSpan.encEnd}`,
      signal: ctrl.signal,
    });
    if ((!upstream.ok && upstream.status !== 206) || !upstream.body) {
      return NextResponse.json({ error: "Could not read encrypted file from Google Drive" }, { status: 502 });
    }
    const plainStream = decryptLmencRangeStream(
      upstream.body,
      parsedMeta.key,
      parsedMeta.header.blockSize,
      fullSpan.firstBlock,
      0,
      rawSize - 1
    );
    return new Response(plainStream, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(rawSize) },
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
  if (disposition === "attachment") contentType = "application/octet-stream";

  const ctrl = new AbortController();
  req.signal.addEventListener("abort", () => ctrl.abort(), { once: true });

  const plainEtag = file.md5Checksum
    ? `"gd-${file.md5Checksum}"`
    : file.sha256Checksum
      ? `"gd-${file.sha256Checksum}"`
      : `"gd-${file.id}-${file.modifiedTime ?? "0"}-${file.size ?? "0"}"`;
  const reqIfRange = req.headers.get("if-range");
  const range = exportOpt || (reqIfRange && reqIfRange !== plainEtag) ? null : req.headers.get("range");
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
    headers["ETag"] = plainEtag;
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
