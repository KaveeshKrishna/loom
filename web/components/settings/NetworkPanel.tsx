"use client";

/**
 * Settings → Network: check whether Direct Home Network (LAN) access is
 * enabled on the server, run a live latency + upload/download speed test,
 * and surface multi-router troubleshooting tips.
 */

import { useCallback, useEffect, useState } from "react";
import { Wifi, Activity, ArrowDown, ArrowUp, Loader2, CheckCircle2, AlertTriangle, Server } from "lucide-react";
import { api } from "@/lib/client/api";
import { formatBytes } from "@/lib/utils";
import { hasNative, openNativeWindow } from "@/lib/client/native";

interface ClientInfoSummary {
  version: string;
  publicUrl: string | null;
  lanConfigured?: boolean;
}

interface SpeedTestResult {
  viaLan: boolean;
  latencyMs: number;
  downloadMbps: number;
  downloadBps: number;
  uploadMbps: number;
  uploadBps: number;
  clientIp: string;
}

export function NetworkPanel() {
  const [info, setInfo] = useState<ClientInfoSummary | null>(null);
  const [testing, setTesting] = useState(false);
  const [phase, setPhase] = useState<string>("");
  const [result, setResult] = useState<SpeedTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inApp, setInApp] = useState(false);

  const loadInfo = useCallback(() => {
    api<ClientInfoSummary>("/api/client/info")
      .then((d) => setInfo(d))
      .catch(() => {});
  }, []);

  useEffect(() => {
    setInApp(hasNative("settings"));
    loadInfo();
  }, [loadInfo]);

  const runSpeedTest = async () => {
    setTesting(true);
    setError(null);
    setResult(null);
    try {
      setPhase("Checking latency & route…");
      const tPing0 = performance.now();
      const ping = await api<{ viaLan: boolean; clientIp: string }>("/api/network/ping");
      const latencyMs = Math.max(1, Math.round(performance.now() - tPing0));

      setPhase("Measuring download speed (8 MB)…");
      const dlBytes = 8 * 1024 * 1024;
      const tDl0 = performance.now();
      const dlRes = await fetch(`/api/network/speedtest?bytes=${dlBytes}&t=${Date.now()}`, { cache: "no-store" });
      if (!dlRes.ok) throw new Error(`Download benchmark failed (HTTP ${dlRes.status})`);
      const dlBuf = await dlRes.arrayBuffer();
      const dlSec = Math.max(0.01, (performance.now() - tDl0) / 1000);
      const dlBps = dlBuf.byteLength / dlSec;
      const downloadMbps = Number(((dlBps * 8) / 1_000_000).toFixed(2));

      setPhase("Measuring upload speed (4 MB)…");
      const ulBytes = 4 * 1024 * 1024;
      const payload = new Uint8Array(ulBytes);
      let x = 0x13579bdf;
      for (let i = 0; i < payload.length; i += 4) {
        x = (Math.imul(x ^ (x >>> 15), 0x85ebca6b) >>> 0);
        payload[i] = x & 0xff;
      }
      const tUl0 = performance.now();
      const ulRes = await fetch("/api/network/speedtest", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload,
        cache: "no-store",
      });
      if (!ulRes.ok) throw new Error(`Upload benchmark failed (HTTP ${ulRes.status})`);
      await ulRes.json();
      const ulSec = Math.max(0.01, (performance.now() - tUl0) / 1000);
      const ulBps = ulBytes / ulSec;
      const uploadMbps = Number(((ulBps * 8) / 1_000_000).toFixed(2));

      setResult({
        viaLan: ping.viaLan,
        latencyMs,
        downloadMbps,
        downloadBps: dlBps,
        uploadMbps,
        uploadBps: ulBps,
        clientIp: ping.clientIp,
      });
    } catch (e) {
      setError((e as Error).message || "Speed test failed");
    } finally {
      setTesting(false);
      setPhase("");
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h2 className="text-base font-semibold">Network &amp; Home LAN</h2>
        <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">
          Inspect how this connection reaches Loom and measure real upload/download speeds directly to memory (without writing to your media drive).
        </p>
      </div>

      {/* Server LAN capability */}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                info?.lanConfigured
                  ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  : "bg-amber-500/10 text-amber-600 dark:text-amber-400"
              }`}
            >
              {info?.lanConfigured ? <CheckCircle2 size={18} /> : <AlertTriangle size={18} />}
            </span>
            <div>
              <p className="text-sm font-medium">
                Direct Home Network (LAN) listener:{" "}
                {info === null ? "Checking…" : info.lanConfigured ? "Enabled" : "Not enabled"}
              </p>
              <p className="text-xs text-[hsl(var(--muted-foreground))] mt-0.5">
                {info?.lanConfigured
                  ? "The Loom Windows and Android apps automatically switch to direct LAN HTTPS when on your home network."
                  : "All uploads currently go through your public domain/tunnel. Run `./scripts/lan.sh enable` on the server to let the desktop and mobile apps upload straight over local Wi-Fi/Ethernet."}
              </p>
            </div>
          </div>
          {inApp && (
            <button
              type="button"
              onClick={() => openNativeWindow("settings")}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-[hsl(var(--accent))]"
            >
              <Wifi size={13} /> Open App LAN Test
            </button>
          )}
        </div>

        <div className="rounded-lg bg-[hsl(var(--muted)/0.45)] px-3 py-2.5 text-xs text-[hsl(var(--muted-foreground))] space-y-1">
          <p className="font-medium text-[hsl(var(--foreground))]">Multi-router / extender setup checklist</p>
          <ul className="list-disc pl-4 space-y-0.5">
            <li>Set any secondary router or Wi-Fi extender to <strong>Access Point (AP / Bridge) mode</strong> so all floors share the same home IP subnet.</li>
            <li>Turn off <strong>Client Isolation / AP Isolation</strong> so devices on Wi-Fi can reach the Ethernet-connected server directly.</li>
            <li>Ensure the server firewall allows the LAN port (for example <code className="px-1 rounded bg-[hsl(var(--muted))]">sudo ufw allow 8443/tcp</code>).</li>
            <li>Remember browsers open Loom through your public address; use the <strong>Loom Windows or Android app</strong> to bypass the internet over direct LAN.</li>
          </ul>
        </div>
      </div>

      {/* Live connection benchmark */}
      <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium flex items-center gap-2">
              <Activity size={16} className="text-[hsl(var(--primary))]" />
              Connection Speed Test
            </p>
            <p className="text-xs text-[hsl(var(--muted-foreground))] mt-0.5">
              Tests round-trip latency, download throughput, and upload throughput from this browser to Loom.
            </p>
          </div>
          <button
            type="button"
            onClick={runSpeedTest}
            disabled={testing}
            className="shrink-0 inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] text-sm font-medium hover:opacity-90 disabled:opacity-60"
          >
            {testing ? <Loader2 size={14} className="animate-spin" /> : <Activity size={14} />}
            {testing ? "Testing…" : "Test Speed"}
          </button>
        </div>

        {testing && phase && (
          <p className="text-xs text-[hsl(var(--muted-foreground))] flex items-center gap-2">
            <Loader2 size={12} className="animate-spin" /> {phase}
          </p>
        )}
        {error && <p className="text-xs text-red-500">{error}</p>}

        {result && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <div className="rounded-lg border p-3 space-y-1">
              <p className="text-[11px] uppercase tracking-wider text-[hsl(var(--muted-foreground))] flex items-center gap-1">
                <Server size={11} /> Route &amp; Latency
              </p>
              <p className="text-base font-semibold tabular-nums">{result.latencyMs} ms</p>
              <p className="text-xs text-[hsl(var(--muted-foreground))]">
                {result.viaLan ? "Direct Home LAN" : "Web / Public route"} · IP {result.clientIp}
              </p>
            </div>
            <div className="rounded-lg border p-3 space-y-1">
              <p className="text-[11px] uppercase tracking-wider text-[hsl(var(--muted-foreground))] flex items-center gap-1">
                <ArrowDown size={11} /> Download
              </p>
              <p className="text-base font-semibold tabular-nums">{result.downloadMbps} Mbps</p>
              <p className="text-xs text-[hsl(var(--muted-foreground))] tabular-nums">{formatBytes(result.downloadBps)}/s</p>
            </div>
            <div className="rounded-lg border p-3 space-y-1">
              <p className="text-[11px] uppercase tracking-wider text-[hsl(var(--muted-foreground))] flex items-center gap-1">
                <ArrowUp size={11} /> Upload
              </p>
              <p className="text-base font-semibold tabular-nums">{result.uploadMbps} Mbps</p>
              <p className="text-xs text-[hsl(var(--muted-foreground))] tabular-nums">{formatBytes(result.uploadBps)}/s</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
