"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2, Loader2, UserCircle2, Pencil, X, Eye, EyeOff, Folder, FolderLock, Ban, HardDrive, Tag, Cloud } from "lucide-react";
import { pickFolder } from "@/components/files/FolderPicker";
import { dialogs } from "@/components/ui/Dialog";
import { toast } from "@/components/ui/Toaster";
import { formatBytes } from "@/lib/utils";
import { CATEGORY_BADGE_CLASSES, CATEGORY_COLORS, type CategoryColor } from "@/lib/user-categories-shared";

interface UserCategory {
  id: string;
  name: string;
  slug: string;
  color: CategoryColor;
  description: string | null;
  isSystem: boolean;
  defaultCanWrite: boolean;
  defaultCanDelete: boolean;
  defaultCanShare: boolean;
  defaultCanAccessGD: boolean;
  defaultCanAddGD: boolean;
  userCount?: number;
}

interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  homeRootPath: string | null;
  storageQuotaBytes: string | null;
  usedBytes?: string;
  canWrite: boolean;
  canDelete: boolean;
  canShare: boolean;
  canAccessGoogleDrive: boolean;
  canAddGoogleDrive: boolean;
  categoryId: string | null;
  category?: { id: string; name: string; slug: string; color: CategoryColor } | null;
  disabled: boolean;
  createdAt: string;
}

type AccountPreset = "FAMILY" | "SCOPED_PARTNER" | "SCOPED_VIEWER" | "OWNER";

const inputCls =
  "w-full px-3 py-1.5 text-sm bg-[hsl(var(--accent))] rounded-lg border focus:outline-none focus:border-[hsl(var(--primary)/0.4)]";
const selectCls =
  "w-full px-3 py-1.5 text-sm bg-[hsl(var(--accent))] rounded-lg border focus:outline-none";

const QUOTA_PRESETS_GB = ["", "5", "10", "50", "100", "250", "500"] as const;

function bytesToGbInput(bytes: string | null): string {
  if (!bytes) return "";
  const gb = Number(bytes) / 1024 ** 3;
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(2);
}

function gbInputToBytes(gbText: string): string | null {
  const t = gbText.trim();
  if (!t) return null;
  const gb = Number(t);
  if (!Number.isFinite(gb) || gb <= 0) return null;
  return String(Math.round(gb * 1024 ** 3));
}

function PasswordInput({
  id,
  value,
  onChange,
  required,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  placeholder?: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <input
        id={id}
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        className={inputCls + " pr-9"}
        placeholder={placeholder ?? "••••••••"}
        autoComplete="new-password"
      />
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
        tabIndex={-1}
        aria-label={show ? "Hide password" : "Show password"}
      >
        {show ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
}

function PrivilegeFields({
  isOwnerRole,
  homeRootPath,
  onPickFolder,
  onClearFolder,
  quotaGb,
  onQuotaGbChange,
  canWrite,
  onCanWriteChange,
  canDelete,
  onCanDeleteChange,
  canShare,
  onCanShareChange,
  canAccessGoogleDrive,
  onCanAccessGoogleDriveChange,
  canAddGoogleDrive,
  onCanAddGoogleDriveChange,
  categoryId,
  onCategoryIdChange,
  categories,
  disabled,
  onDisabledChange,
  requireRoot,
}: {
  isOwnerRole: boolean;
  homeRootPath: string | null;
  onPickFolder: () => void;
  onClearFolder: () => void;
  quotaGb: string;
  onQuotaGbChange: (v: string) => void;
  canWrite: boolean;
  onCanWriteChange: (v: boolean) => void;
  canDelete: boolean;
  onCanDeleteChange: (v: boolean) => void;
  canShare: boolean;
  onCanShareChange: (v: boolean) => void;
  canAccessGoogleDrive: boolean;
  onCanAccessGoogleDriveChange: (v: boolean) => void;
  canAddGoogleDrive: boolean;
  onCanAddGoogleDriveChange: (v: boolean) => void;
  categoryId: string | null;
  onCategoryIdChange: (v: string | null) => void;
  categories: UserCategory[];
  disabled?: boolean;
  onDisabledChange?: (v: boolean) => void;
  requireRoot?: boolean;
}) {
  if (isOwnerRole) return null;
  return (
    <div className="space-y-3 pt-2 border-t">
      <div>
        <label className="text-xs font-medium mb-1 block">Account category / title</label>
        <select
          value={categoryId ?? ""}
          onChange={(e) => onCategoryIdChange(e.target.value || null)}
          className={selectCls}
        >
          <option value="">Family (default)</option>
          {categories.filter((c) => !c.isSystem).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="text-xs font-medium mb-1 block">
          Home folder (Virtual Root)
          {requireRoot && <span className="text-rose-500 ml-1">*</span>}
        </label>
        <p className="text-[11px] text-[hsl(var(--muted-foreground))] mb-1.5">
          {homeRootPath
            ? "This user treats this folder as their entire Home (/). Parent and sibling folders do not exist for them."
            : "Unscoped: sees full `/` filtered only by rules in Settings → Permissions."}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex-1 min-w-[160px] flex items-center gap-2 px-3 py-1.5 text-sm bg-[hsl(var(--accent))] rounded-lg border">
            {homeRootPath ? <FolderLock size={14} className="text-[hsl(var(--primary))] shrink-0" /> : <Folder size={14} className="text-[hsl(var(--muted-foreground))] shrink-0" />}
            <span className="truncate font-mono text-xs">{homeRootPath || "/ (Full tree + ACL rules)"}</span>
          </div>
          <button
            type="button"
            onClick={onPickFolder}
            className="px-3 py-1.5 text-xs font-medium rounded-lg border hover:bg-[hsl(var(--accent))] shrink-0"
          >
            Choose folder…
          </button>
          {homeRootPath && !requireRoot && (
            <button
              type="button"
              onClick={onClearFolder}
              className="px-2.5 py-1.5 text-xs rounded-lg text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] shrink-0"
              title="Reset to full library"
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {!isOwnerRole && (
        <div>
          <label className="text-xs font-medium mb-1 block">Storage quota (GB)</label>
          <div className="flex flex-wrap items-center gap-1.5">
            {QUOTA_PRESETS_GB.map((gb) => (
              <button
                key={gb || "unlimited"}
                type="button"
                onClick={() => onQuotaGbChange(gb)}
                className={`px-2 py-1 text-xs rounded-md border transition-colors ${
                  quotaGb === gb
                    ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))] font-medium"
                    : "hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]"
                }`}
              >
                {gb ? `${gb} GB` : "Unlimited"}
              </button>
            ))}
            <input
              type="number"
              min="0.1"
              step="any"
              value={quotaGb}
              onChange={(e) => onQuotaGbChange(e.target.value)}
              placeholder="Custom GB"
              className="w-24 px-2 py-1 text-xs bg-[hsl(var(--accent))] rounded-md border focus:outline-none"
            />
          </div>
          <p className="text-[11px] text-[hsl(var(--muted-foreground))] mt-1">
            Counts live files, Trash items in this workspace, and active uploads.
          </p>
        </div>
      )}

      <div className="space-y-1.5">
        <p className="text-xs font-medium">Capabilities</p>
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <input type="checkbox" checked={canWrite} onChange={(e) => onCanWriteChange(e.target.checked)} />
          <span>Can upload, create, edit, move &amp; rename files</span>
        </label>
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <input type="checkbox" checked={canDelete} onChange={(e) => onCanDeleteChange(e.target.checked)} />
          <span>Can delete items (move to Trash, overwrite &amp; empty Trash)</span>
        </label>
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <input type="checkbox" checked={canShare} onChange={(e) => onCanShareChange(e.target.checked)} />
          <span>Can create public share links</span>
        </label>
        <div className="pt-2 mt-2 border-t space-y-1.5">
          <p className="text-xs font-medium flex items-center gap-1.5"><Cloud size={12} className="text-[hsl(var(--primary))]" /> Google Drive permissions (OFF by default)</p>
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              checked={canAccessGoogleDrive}
              onChange={(e) => {
                onCanAccessGoogleDriveChange(e.target.checked);
                if (!e.target.checked) onCanAddGoogleDriveChange(false);
              }}
            />
            <span>Can access Google Drives shared with them</span>
          </label>
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              checked={canAddGoogleDrive}
              onChange={(e) => {
                onCanAddGoogleDriveChange(e.target.checked);
                if (e.target.checked) onCanAccessGoogleDriveChange(true);
              }}
            />
            <span>Can connect their own Google Drive(s) and share them with eligible users</span>
          </label>
        </div>
        {onDisabledChange && (
          <label className="flex items-center gap-2 text-xs cursor-pointer text-rose-600 dark:text-rose-400 pt-1">
            <input type="checkbox" checked={!!disabled} onChange={(e) => onDisabledChange(e.target.checked)} />
            <span>Suspend account (blocks sign-in, apps &amp; public share links immediately)</span>
          </label>
        )}
      </div>
    </div>
  );
}

export function UsersPanel() {
  const [users, setUsers] = useState<User[]>([]);
  const [categories, setCategories] = useState<UserCategory[]>([]);
  const [showCategories, setShowCategories] = useState(false);
  const [catForm, setCatForm] = useState({ name: "", color: "emerald" as CategoryColor, description: "" });
  const [savingCat, setSavingCat] = useState(false);
  const [loading, setLoading] = useState(true);

  // Create form
  const [showForm, setShowForm] = useState(false);
  const [preset, setPreset] = useState<AccountPreset>("FAMILY");
  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
    role: "FAMILY",
    homeRootPath: null as string | null,
    quotaGb: "",
    canWrite: true,
    canDelete: true,
    canShare: true,
    canAccessGoogleDrive: false,
    canAddGoogleDrive: false,
    categoryId: null as string | null,
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  // Edit modal
  const [editUser, setEditUser] = useState<User | null>(null);
  const [editForm, setEditForm] = useState({
    name: "",
    role: "FAMILY",
    password: "",
    homeRootPath: null as string | null,
    quotaGb: "",
    canWrite: true,
    canDelete: true,
    canShare: true,
    canAccessGoogleDrive: false,
    canAddGoogleDrive: false,
    categoryId: null as string | null,
    disabled: false,
  });
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState("");

  const load = () => {
    Promise.all([
      fetch("/api/users").then((r) => r.json()),
      fetch("/api/user-categories").then((r) => r.ok ? r.json() : { categories: [] }),
    ])
      .then(([u, c]) => {
        setUsers(u.users ?? []);
        setCategories(c.categories ?? []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const createCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!catForm.name.trim()) return;
    setSavingCat(true);
    try {
      const res = await fetch("/api/user-categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(catForm),
      });
      const d = await res.json();
      if (!res.ok) toast.error(d.error ?? "Could not create category");
      else {
        setCatForm({ name: "", color: "emerald", description: "" });
        toast.success(`Category "${d.category.name}" created`);
        load();
      }
    } finally {
      setSavingCat(false);
    }
  };

  const deleteCategory = async (cat: UserCategory) => {
    const ok = await dialogs.confirm({
      title: `Delete category "${cat.name}"?`,
      message: "Users in this category will fall back to the default Family label.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const res = await fetch(`/api/user-categories/${cat.id}`, { method: "DELETE" });
    if (res.ok) load();
    else {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "Could not delete category");
    }
  };

  const applyPreset = (p: AccountPreset) => {
    setPreset(p);
    if (p === "OWNER") {
      setForm((f) => ({ ...f, role: "OWNER", homeRootPath: null, quotaGb: "", canWrite: true, canDelete: true, canShare: true }));
    } else if (p === "FAMILY") {
      setForm((f) => ({ ...f, role: "FAMILY", homeRootPath: null, quotaGb: "", canWrite: true, canDelete: true, canShare: true }));
    } else if (p === "SCOPED_PARTNER") {
      setForm((f) => ({ ...f, role: "FAMILY", canWrite: true, canDelete: true, canShare: false }));
    } else if (p === "SCOPED_VIEWER") {
      setForm((f) => ({ ...f, role: "FAMILY", quotaGb: "", canWrite: false, canDelete: false, canShare: false }));
    }
  };

  // ── Create ──────────────────────────────────────────────────────────────────
  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((preset === "SCOPED_PARTNER" || preset === "SCOPED_VIEWER") && !form.homeRootPath) {
      setError("Choose a Home folder for this scoped account.");
      return;
    }
    setSubmitting(true); setError("");
    const res = await fetch("/api/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: form.name,
        email: form.email,
        password: form.password,
        role: form.role,
        homeRootPath: form.role === "OWNER" ? null : form.homeRootPath,
        storageQuotaBytes: form.role === "OWNER" ? null : gbInputToBytes(form.quotaGb),
        canWrite: form.canWrite,
        canDelete: form.canDelete,
        canShare: form.canShare,
        canAccessGoogleDrive: form.canAccessGoogleDrive,
        canAddGoogleDrive: form.canAddGoogleDrive,
        categoryId: form.role === "OWNER" ? null : form.categoryId,
      }),
    });
    const data = await res.json();
    if (!res.ok) { setError(data.error ?? "Failed"); setSubmitting(false); return; }
    setPreset("FAMILY");
    setForm({ name: "", email: "", password: "", role: "FAMILY", homeRootPath: null, quotaGb: "", canWrite: true, canDelete: true, canShare: true, canAccessGoogleDrive: false, canAddGoogleDrive: false, categoryId: null });
    setShowForm(false); setSubmitting(false); load();
  };

  // ── Delete ──────────────────────────────────────────────────────────────────
  const handleDelete = async (id: string, name: string) => {
    const ok = await dialogs.confirm({
      title: `Delete user "${name}"?`,
      message: "Their sessions, paired devices, and permissions will be deleted. This cannot be undone.",
      confirmLabel: "Delete user",
      danger: true,
    });
    if (!ok) return;
    await fetch(`/api/users/${id}`, { method: "DELETE" });
    load();
  };

  // ── Edit ────────────────────────────────────────────────────────────────────
  const openEdit = (user: User) => {
    setEditUser(user);
    setEditForm({
      name: user.name,
      role: user.role,
      password: "",
      homeRootPath: user.homeRootPath,
      quotaGb: bytesToGbInput(user.storageQuotaBytes),
      canWrite: user.canWrite,
      canDelete: user.canDelete,
      canShare: user.canShare,
      canAccessGoogleDrive: user.canAccessGoogleDrive,
      canAddGoogleDrive: user.canAddGoogleDrive,
      categoryId: user.categoryId ?? null,
      disabled: user.disabled,
    });
    setEditError("");
  };

  const handleEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editUser) return;
    setEditSubmitting(true); setEditError("");
    const body: Record<string, unknown> = {
      name: editForm.name,
      role: editForm.role,
      homeRootPath: editForm.role === "OWNER" ? null : editForm.homeRootPath,
      storageQuotaBytes: editForm.role === "OWNER" ? null : gbInputToBytes(editForm.quotaGb),
      canWrite: editForm.canWrite,
      canDelete: editForm.canDelete,
      canShare: editForm.canShare,
      canAccessGoogleDrive: editForm.role === "OWNER" ? true : editForm.canAccessGoogleDrive,
      canAddGoogleDrive: editForm.role === "OWNER" ? true : editForm.canAddGoogleDrive,
      categoryId: editForm.role === "OWNER" ? null : editForm.categoryId,
      disabled: editForm.disabled,
    };
    if (editForm.password) body.password = editForm.password;
    const res = await fetch(`/api/users/${editUser.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) { setEditError(data.error ?? "Failed"); setEditSubmitting(false); return; }
    setEditUser(null); setEditSubmitting(false); load();
  };

  return (
    <div className="max-w-3xl space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Users</h2>
          <p className="text-sm text-[hsl(var(--muted-foreground))] mt-0.5">Manage accounts, scoped Home Roots, quotas, and privileges.</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowCategories((v) => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border hover:bg-[hsl(var(--accent))] transition-colors"
          >
            <Tag size={14} /> Categories
          </button>
          <button
            id="settings-add-user"
            onClick={() => setShowForm((v) => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 transition-opacity shrink-0"
          >
            <Plus size={15} /> Add user
          </button>
        </div>
      </div>

      {/* Custom categories manager */}
      {showCategories && (
        <div className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-3">
          <div>
            <h3 className="text-sm font-semibold">Custom Account Categories</h3>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">Create labels like Friends, Work, Clients, or Guests. &quot;Owner&quot; is reserved for server admins.</p>
          </div>
          <form onSubmit={createCategory} className="flex flex-wrap items-center gap-2">
            <input
              value={catForm.name}
              onChange={(e) => setCatForm((c) => ({ ...c, name: e.target.value }))}
              placeholder="e.g. Friends, Work, Clients"
              required
              className="flex-1 min-w-[160px] px-3 py-1.5 text-sm bg-[hsl(var(--accent))] rounded-lg border focus:outline-none"
            />
            <select
              value={catForm.color}
              onChange={(e) => setCatForm((c) => ({ ...c, color: e.target.value as CategoryColor }))}
              className="px-3 py-1.5 text-sm bg-[hsl(var(--accent))] rounded-lg border"
            >
              {CATEGORY_COLORS.map((col) => (
                <option key={col} value={col}>{col}</option>
              ))}
            </select>
            <button type="submit" disabled={savingCat} className="px-3 py-1.5 text-sm font-medium bg-[hsl(var(--primary))] text-white rounded-lg flex items-center gap-1.5">
              {savingCat && <Loader2 size={13} className="animate-spin" />} Add
            </button>
          </form>
          <div className="flex flex-wrap gap-2">
            {categories.map((cat) => (
              <span key={cat.id} className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${CATEGORY_BADGE_CLASSES[cat.color] ?? CATEGORY_BADGE_CLASSES.slate}`}>
                {cat.name}
                <span className="opacity-65">({cat.userCount ?? 0})</span>
                {!cat.isSystem && (
                  <button type="button" onClick={() => deleteCategory(cat)} className="hover:opacity-100 opacity-60" aria-label={`Delete ${cat.name}`}>
                    <X size={11} />
                  </button>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Create form */}
      {showForm && (
        <form onSubmit={handleCreate} className="bg-[hsl(var(--card))] border rounded-xl p-4 space-y-4">
          <h3 className="text-sm font-semibold">New user</h3>
          <div>
            <label className="text-xs font-medium mb-1.5 block">Account type</label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {([
                ["FAMILY", "Family", "Full / + ACL rules"],
                ["SCOPED_PARTNER", "Scoped Partner", "1 folder as Home (/)"],
                ["SCOPED_VIEWER", "Scoped Viewer", "1 folder, read-only"],
                ["OWNER", "Owner", "Full admin"],
              ] as const).map(([key, title, desc]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => applyPreset(key)}
                  className={`text-left p-2.5 rounded-lg border transition-colors ${
                    preset === key ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.08)]" : "hover:bg-[hsl(var(--accent))]"
                  }`}
                >
                  <p className="text-xs font-semibold">{title}</p>
                  <p className="text-[11px] text-[hsl(var(--muted-foreground))]">{desc}</p>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="text-xs font-medium mb-1 block">Name</label>
              <input id="new-user-name" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} required className={inputCls} placeholder="Full name" />
            </div>
            <div>
              <label className="text-xs font-medium mb-1 block">Email</label>
              <input id="new-user-email" type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} required className={inputCls} placeholder="user@example.com" />
            </div>
            <div>
              <label className="text-xs font-medium mb-1 block">Password</label>
              <PasswordInput id="new-user-password" value={form.password} onChange={(v) => setForm((f) => ({ ...f, password: v }))} required />
            </div>
          </div>

          <PrivilegeFields
            isOwnerRole={form.role === "OWNER"}
            homeRootPath={form.homeRootPath}
            requireRoot={preset === "SCOPED_PARTNER" || preset === "SCOPED_VIEWER"}
            onPickFolder={async () => {
              const picked = await pickFolder({ title: "Choose Home folder (Virtual Root)", confirmLabel: "Use", start: form.homeRootPath ?? "" });
              if (picked !== null) {
                if (!picked) {
                  setError("Please select a specific folder (not /) for a Scoped Home Root.");
                  return;
                }
                setError("");
                setForm((f) => ({ ...f, homeRootPath: picked }));
              }
            }}
            onClearFolder={() => setForm((f) => ({ ...f, homeRootPath: null, quotaGb: "" }))}
            quotaGb={form.quotaGb}
            onQuotaGbChange={(v) => setForm((f) => ({ ...f, quotaGb: v }))}
            canWrite={form.canWrite}
            onCanWriteChange={(v) => setForm((f) => ({ ...f, canWrite: v }))}
            canDelete={form.canDelete}
            onCanDeleteChange={(v) => setForm((f) => ({ ...f, canDelete: v }))}
            canShare={form.canShare}
            onCanShareChange={(v) => setForm((f) => ({ ...f, canShare: v }))}
            canAccessGoogleDrive={form.canAccessGoogleDrive}
            onCanAccessGoogleDriveChange={(v) => setForm((f) => ({ ...f, canAccessGoogleDrive: v }))}
            canAddGoogleDrive={form.canAddGoogleDrive}
            onCanAddGoogleDriveChange={(v) => setForm((f) => ({ ...f, canAddGoogleDrive: v }))}
            categoryId={form.categoryId}
            onCategoryIdChange={(v) => setForm((f) => ({ ...f, categoryId: v }))}
            categories={categories}
          />

          {error && <p className="text-xs text-[hsl(var(--destructive))]">{error}</p>}
          <div className="flex gap-2 justify-end">
            <button type="button" onClick={() => setShowForm(false)} className="px-3 py-1.5 text-sm rounded-lg hover:bg-[hsl(var(--accent))] transition-colors">Cancel</button>
            <button id="new-user-submit" type="submit" disabled={submitting} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 disabled:opacity-60 transition-all">
              {submitting && <Loader2 size={13} className="animate-spin" />} Create
            </button>
          </div>
        </form>
      )}

      {/* User list */}
      <div className="divide-y border rounded-xl overflow-hidden">
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 size={20} className="animate-spin text-[hsl(var(--muted-foreground))]" /></div>
        ) : (
          users.map((user) => {
            const isScoped = user.role !== "OWNER" && !!user.homeRootPath;
            const used = Number(user.usedBytes ?? "0");
            const quota = user.storageQuotaBytes ? Number(user.storageQuotaBytes) : null;
            return (
              <div key={user.id} className={`flex flex-col sm:flex-row sm:items-center gap-3 px-4 py-3 ${user.disabled ? "opacity-65 bg-[hsl(var(--muted)/0.25)]" : ""}`}>
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  <div className="w-8 h-8 rounded-full bg-[hsl(var(--primary)/0.12)] flex items-center justify-center shrink-0">
                    <UserCircle2 size={18} className="text-[hsl(var(--primary))]" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-medium truncate">{user.name}</p>
                      <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${user.role === "OWNER" ? "bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))]" : user.category ? CATEGORY_BADGE_CLASSES[user.category.color] ?? CATEGORY_BADGE_CLASSES.slate : isScoped ? "bg-indigo-500/12 text-indigo-600 dark:text-indigo-400" : "bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]"}`}>
                        {user.role === "OWNER" ? "Owner" : user.category?.name ?? (isScoped ? "Scoped" : "Family")}
                      </span>
                      {user.role !== "OWNER" && user.canAddGoogleDrive && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-400">Can add Drive</span>
                      )}
                      {user.role !== "OWNER" && !user.canAddGoogleDrive && user.canAccessGoogleDrive && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-400">Drive enabled</span>
                      )}
                      {user.disabled && (
                        <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400 font-medium">
                          <Ban size={10} /> Suspended
                        </span>
                      )}
                      {user.role !== "OWNER" && !user.canWrite && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400">Read-only</span>
                      )}
                      {user.role !== "OWNER" && user.canWrite && !user.canDelete && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400">No delete</span>
                      )}
                      {user.role !== "OWNER" && !user.canShare && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">No public shares</span>
                      )}
                    </div>
                    <p className="text-xs text-[hsl(var(--muted-foreground))] truncate">{user.email}</p>
                    {(isScoped || quota !== null) && (
                      <div className="mt-1.5 space-y-1">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                          {isScoped && (
                            <span className="inline-flex items-center gap-1 font-mono">
                              <FolderLock size={11} /> Home: {user.homeRootPath}
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1">
                            <HardDrive size={11} /> {quota ? `${formatBytes(used)} / ${formatBytes(quota)}` : `${formatBytes(used)} (no quota)`}
                          </span>
                        </div>
                        {quota && quota > 0 && (
                          <div className="h-1.5 max-w-xs rounded-full bg-[hsl(var(--muted))] overflow-hidden">
                            <div
                              className={
                                used / quota > 0.9
                                  ? "h-full bg-red-500"
                                  : used / quota > 0.75
                                    ? "h-full bg-amber-500"
                                    : "h-full bg-[hsl(var(--primary))]"
                              }
                              style={{ width: `${Math.min(100, Math.round((used / quota) * 100))}%` }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                {user.role !== "OWNER" && (
                  <div className="flex items-center gap-1 self-end sm:self-center shrink-0">
                    <button id={`edit-user-${user.id}`} onClick={() => openEdit(user)} className="p-1.5 rounded-md text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--primary))] hover:bg-[hsl(var(--accent))] transition-colors" title="Edit user">
                      <Pencil size={14} />
                    </button>
                    <button id={`delete-user-${user.id}`} onClick={() => handleDelete(user.id, user.name)} className="p-1.5 rounded-md text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))] hover:bg-[hsl(var(--accent))] transition-colors" title="Delete user">
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Edit modal */}
      {editUser && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 overflow-y-auto"
          onClick={(e) => { if (e.target === e.currentTarget && !editSubmitting) setEditUser(null); }}
          onKeyDown={(e) => { if (e.key === "Escape" && !editSubmitting) setEditUser(null); }}
        >
          <form onSubmit={handleEdit} className="bg-[hsl(var(--card))] border rounded-2xl p-6 w-full max-w-md shadow-2xl space-y-4 my-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Edit user</h3>
              <button type="button" onClick={() => setEditUser(null)} className="p-1 rounded-md hover:bg-[hsl(var(--accent))] transition-colors"><X size={16} /></button>
            </div>

            <div>
              <label className="text-xs font-medium mb-1 block text-[hsl(var(--muted-foreground))]">Email (read-only)</label>
              <p className="text-sm px-3 py-1.5 bg-[hsl(var(--accent)/0.5)] rounded-lg border border-dashed">{editUser.email}</p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium mb-1 block">Display name</label>
                <input id="edit-user-name" value={editForm.name} onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))} required className={inputCls} placeholder="Full name" />
              </div>
              <div>
                <label className="text-xs font-medium mb-1 block">Role</label>
                <select id="edit-user-role" value={editForm.role} onChange={(e) => setEditForm((f) => ({ ...f, role: e.target.value }))} className={selectCls}>
                  <option value="FAMILY">Family / Scoped</option>
                  <option value="OWNER">Owner</option>
                </select>
              </div>
            </div>

            <div>
              <label className="text-xs font-medium mb-1 block">
                New password{" "}
                <span className="text-[hsl(var(--muted-foreground))] font-normal">(leave blank to keep current)</span>
              </label>
              <PasswordInput id="edit-user-password" value={editForm.password} onChange={(v) => setEditForm((f) => ({ ...f, password: v }))} />
            </div>

            <PrivilegeFields
              isOwnerRole={editForm.role === "OWNER"}
              homeRootPath={editForm.homeRootPath}
              onPickFolder={async () => {
                const picked = await pickFolder({ title: "Choose Home folder (Virtual Root)", confirmLabel: "Use", start: editForm.homeRootPath ?? "" });
                if (picked !== null) {
                  setEditForm((f) => ({ ...f, homeRootPath: picked || null }));
                }
              }}
              onClearFolder={() => setEditForm((f) => ({ ...f, homeRootPath: null, quotaGb: "" }))}
              quotaGb={editForm.quotaGb}
              onQuotaGbChange={(v) => setEditForm((f) => ({ ...f, quotaGb: v }))}
              canWrite={editForm.canWrite}
              onCanWriteChange={(v) => setEditForm((f) => ({ ...f, canWrite: v }))}
              canDelete={editForm.canDelete}
              onCanDeleteChange={(v) => setEditForm((f) => ({ ...f, canDelete: v }))}
              canShare={editForm.canShare}
              onCanShareChange={(v) => setEditForm((f) => ({ ...f, canShare: v }))}
              canAccessGoogleDrive={editForm.canAccessGoogleDrive}
              onCanAccessGoogleDriveChange={(v) => setEditForm((f) => ({ ...f, canAccessGoogleDrive: v }))}
              canAddGoogleDrive={editForm.canAddGoogleDrive}
              onCanAddGoogleDriveChange={(v) => setEditForm((f) => ({ ...f, canAddGoogleDrive: v }))}
              categoryId={editForm.categoryId}
              onCategoryIdChange={(v) => setEditForm((f) => ({ ...f, categoryId: v }))}
              categories={categories}
              disabled={editForm.disabled}
              onDisabledChange={(v) => setEditForm((f) => ({ ...f, disabled: v }))}
            />

            {editError && <p className="text-xs text-[hsl(var(--destructive))]">{editError}</p>}

            <div className="flex gap-2 justify-end pt-1">
              <button type="button" onClick={() => setEditUser(null)} className="px-3 py-1.5 text-sm rounded-lg hover:bg-[hsl(var(--accent))] transition-colors">Cancel</button>
              <button id="edit-user-submit" type="submit" disabled={editSubmitting} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-[hsl(var(--primary))] text-white rounded-lg hover:opacity-90 disabled:opacity-60 transition-all">
                {editSubmitting && <Loader2 size={13} className="animate-spin" />} Save changes
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
