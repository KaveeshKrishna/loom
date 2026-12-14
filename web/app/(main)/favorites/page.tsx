"use client";

import { useState } from "react";
import { Star } from "lucide-react";
import { CollectionView, EmptyCollection } from "@/components/files/CollectionView";
import { useUserCaps } from "@/components/layout/TopBarContext";
import type { LNode } from "@/lib/client/types";

interface FavoriteEntry {
  id: string;
  fileNode: LNode;
  user?: { id: string; name: string; email: string };
}

export default function FavoritesPage() {
  const { isOwner } = useUserCaps();
  const [viewAll, setViewAll] = useState(false);

  return (
    <div>
      {isOwner && (
        <div className="px-4 sm:px-6 pt-4 pb-1 flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b">
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            {viewAll
              ? "Viewing starred items across all user accounts."
              : "Your personal starred items. Only you can see this list."}
          </p>
          <div className="inline-flex rounded-lg border p-0.5 bg-[hsl(var(--muted)/0.4)] self-start shrink-0 mb-2 sm:mb-2">
            <button
              type="button"
              onClick={() => setViewAll(false)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${!viewAll ? "bg-[hsl(var(--background))] shadow-sm" : "text-[hsl(var(--muted-foreground))]"}`}
            >
              My starred
            </button>
            <button
              type="button"
              onClick={() => setViewAll(true)}
              className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${viewAll ? "bg-[hsl(var(--background))] shadow-sm" : "text-[hsl(var(--muted-foreground))]"}`}
            >
              All users&apos; starred
            </button>
          </div>
        </div>
      )}
      <CollectionView
        key={viewAll ? "all" : "mine"}
        title="Starred"
        href="/favorites"
        url={viewAll ? "/api/favorites?all=1" : "/api/favorites"}
        nodesKey="favorites"
        map={(f) => {
          const item = f as FavoriteEntry;
          return viewAll && item.user
            ? { ...item.fileNode, name: `${item.fileNode.name} · ${item.user.name}` }
            : item.fileNode;
        }}
        empty={
          <EmptyCollection
            icon={<Star size={44} strokeWidth={1.2} />}
            title={viewAll ? "No starred items from any user yet" : "Nothing starred yet"}
            text={viewAll ? "Files and folders starred by any account will appear here." : "Star files and folders from their menu to keep them one click away."}
          />
        }
      />
    </div>
  );
}
