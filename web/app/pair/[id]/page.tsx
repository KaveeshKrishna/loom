/**
 * /pair/:id — allow or decline an app's request to sign in (lib/devices.ts,
 * "approve" flow). Usually opened inside the app's own window. Signed-out
 * visitors go to the sign-in page and come back here afterwards.
 */
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/http";
import { getPendingPairing } from "@/lib/devices";
import { PairApprove } from "@/components/devices/PairApprove";

export const dynamic = "force-dynamic";

export default async function PairPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getSessionUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/pair/${id}`)}`);
  if (user.disabled) redirect("/login?disabled=1");
  const request = await getPendingPairing(id);
  return <PairApprove request={request && { ...request, createdAt: request.createdAt.toISOString(), expiresAt: request.expiresAt.toISOString() }} userName={user.name} />;
}
