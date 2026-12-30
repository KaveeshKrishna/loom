import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/http";
import { BackupsDashboard } from "@/components/backups/BackupsDashboard";
import { BrowserOnlyNotice } from "@/components/layout/BrowserOnlyNotice";

export const dynamic = "force-dynamic";

export default async function BackupsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (user.disabled) redirect("/login?disabled=1");
  if (user.role !== "OWNER") redirect("/files");
  if (user.deviceId) {
    return <BrowserOnlyNotice feature="LoomVault backups" targetPath="/backups" />;
  }
  return <BackupsDashboard />;
}
