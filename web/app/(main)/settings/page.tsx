import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/http";
import { SettingsShell } from "@/components/settings/SettingsShell";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (user.disabled) redirect("/login?disabled=1");
  if (user.role !== "OWNER") redirect("/files");
  return <SettingsShell />;
}
