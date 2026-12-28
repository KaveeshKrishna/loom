import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { BackupsDashboard } from "@/components/backups/BackupsDashboard";

export const dynamic = "force-dynamic";

export default async function BackupsPage() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) redirect("/login");
  const user = await prisma.user.findUnique({ where: { email: session.user.email! }, select: { role: true } });
  if (user?.role !== "OWNER") redirect("/files");
  return <BackupsDashboard />;
}
