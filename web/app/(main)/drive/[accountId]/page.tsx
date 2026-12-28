import { Suspense } from "react";
import { DriveBrowser } from "@/components/gdrive/DriveBrowser";

export default function DriveAccountPage() {
  return (
    <Suspense fallback={null}>
      <DriveBrowser />
    </Suspense>
  );
}
