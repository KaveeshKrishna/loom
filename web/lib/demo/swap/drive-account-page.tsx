/**
 * DEMO BUILD ONLY — replaces web/app/(main)/drive/[accountId]/page.tsx.
 */
import { Suspense } from "react";
import { DriveBrowser } from "@/components/gdrive/DriveBrowser";

export function generateStaticParams() {
  return [{ accountId: "demo_gd_1" }, { accountId: "demo_gd_2" }];
}

export default function DriveAccountPage() {
  return (
    <Suspense fallback={null}>
      <DriveBrowser />
    </Suspense>
  );
}
