/** DELETE /api/fs/trash/[id] — permanently delete one trash item. */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { deleteTrashItemForever } from "@/lib/file-ops";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  await assertMediaWriteAllowed();
  const user = await requireUser();
  const scope = await getUserScope(user);
  const { id } = await params;
  await deleteTrashItemForever(user, id, scope.acl);
  return NextResponse.json({ success: true });
});
