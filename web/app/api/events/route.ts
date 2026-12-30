/**
 * GET /api/events — Server-Sent Events stream of index changes.
 *
 * Browsers subscribe once and refresh only the folder that changed (a new
 * upload, a thumbnail finishing in the background, another user's edit).
 * Events are filtered by the viewer's permissions. A comment ping every 25 s
 * keeps proxies from closing the idle connection.
 *
 * Reverse proxies must not buffer this route (nginx: proxy_buffering off —
 * see docs/REVERSE-PROXY.md).
 */
import { prisma } from "@/lib/prisma";
import { route, requireUser, getSessionId, SESSION_USER_SELECT } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { subscribe, filterEventForScope, type LoomEvent } from "@/lib/events";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const user = await requireUser();
  let linkedDeviceId = user.deviceId ?? null;
  if (!linkedDeviceId) {
    const sid = await getSessionId();
    if (sid) {
      const s = await prisma.session.findUnique({ where: { id: sid }, select: { deviceId: true } });
      linkedDeviceId = s?.deviceId ?? null;
    }
  }
  let currentScope = await getUserScope(user);
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      const onEvent = (ev: LoomEvent) => {
        if (ev.type === "scope_updated") {
          if (ev.userId === currentScope.userId || ev.userId === "*") {
            void prisma.user
              .findUnique({ where: { id: currentScope.userId }, select: SESSION_USER_SELECT })
              .then(async (fresh) => {
                if (!fresh || fresh.disabled) {
                  cleanup();
                  return;
                }
                currentScope = await getUserScope(fresh);
                send(`data: ${JSON.stringify({ type: "changed", dirs: ["*"], reason: "scope" })}\n\n`);
              })
              .catch(() => {});
          }
          return;
        }
        if (linkedDeviceId && ev.dirs?.includes("__devices__") && (!ev.userId || ev.userId === currentScope.userId)) {
          void prisma.device
            .findUnique({ where: { id: linkedDeviceId }, select: { id: true, blockedAt: true } })
            .then((d) => {
              if (!d || d.blockedAt) cleanup();
            })
            .catch(() => {});
        }
        const filtered = filterEventForScope(ev, currentScope);
        if (!filtered) return;
        send(`data: ${JSON.stringify(filtered)}\n\n`);
      };
      const unsubscribe = await subscribe(onEvent);
      const ping = setInterval(() => send(`: ping\n\n`), 25_000);
      cleanup = () => {
        clearInterval(ping);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      if (req.signal.aborted) {
        cleanup();
        return;
      }
      req.signal.addEventListener("abort", () => cleanup(), { once: true });
      send(`retry: 5000\n: connected\n\n`);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});
