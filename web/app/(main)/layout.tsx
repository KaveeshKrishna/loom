import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { MainShell } from "@/components/layout/MainShell";

export default async function MainLayout({ children }: { children: React.ReactNode }) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) redirect("/login");

  const user = await prisma.user.findUnique({
    where: { email: session.user.email! },
    select: {
      name: true,
      email: true,
      role: true,
      homeRootPath: true,
      canWrite: true,
      canDelete: true,
      canShare: true,
      canAccessGoogleDrive: true,
      canAddGoogleDrive: true,
      disabled: true,
      scopeVersion: true,
    },
  });
  if (!user) redirect("/login");
  if (user.disabled) redirect("/login?disabled=1");

  const isOwner = user.role === "OWNER";
  const hasDriveGrant = isOwner
    ? true
    : user.canAccessGoogleDrive || user.canAddGoogleDrive
      ? true
      : (await prisma.googleDrivePermission.count({ where: { userId: session.user.id, canView: true } })) > 0;
  return (
    <MainShell
      userName={user.name}
      userEmail={user.email}
      isOwner={isOwner}
      capabilities={{
        isOwner,
        scoped: !isOwner && Boolean(user.homeRootPath),
        canWrite: isOwner || user.canWrite,
        canDelete: isOwner || user.canDelete,
        canShare: isOwner || user.canShare,
        canAccessGoogleDrive: isOwner || user.canAccessGoogleDrive || hasDriveGrant,
        canAddGoogleDrive: isOwner || user.canAddGoogleDrive,
        scopeVersion: user.scopeVersion,
      }}
    >
      {children}
    </MainShell>
  );
}
