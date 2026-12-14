/**
 * End-to-end security & privilege UI tests (desktop + mobile viewports):
 *  - Scoped Home Root user management form & responsive rendering
 *  - Partner virtual root UI isolation, hidden capacity meter, read-only menu gating
 *  - Scope-shared Trash attribution (deleter name + date/time) & Owner-only Favorites switch
 */
import { test, expect, request } from "@playwright/test";
import { BASE, OWNER, sha256 } from "../api/helpers.ts";

test.describe("Security, scoped root & privilege UI", () => {
  test("Owner Users form supports scoped workspaces, quotas & permissions without horizontal overflow", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop" && info.project.name !== "iphone", "desktop & mobile layout check");
    await page.goto("/settings?tab=users");
    const addBtn = page.getByRole("button", { name: "Add user" });
    await expect(addBtn).toBeVisible();
    await addBtn.click();

    await expect(page.getByText("Home folder (Virtual Root)")).toBeVisible();
    await expect(page.getByText("Can upload, create, edit, move & rename files")).toBeVisible();
    await expect(page.getByText("Can delete items (move to Trash, overwrite & empty Trash)")).toBeVisible();
    await expect(page.getByText("Can create public share links")).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, "Users form fits viewport cleanly").toBeLessThanOrEqual(1);
    await page.screenshot({ path: `e2e-results/screens/${info.project.name}/settings-users-modal.png` });
  });

  test("Partner scoped isolation, scope-shared Trash attribution & Owner Favorites switch", async ({ page, browser }, info) => {
    test.skip(info.project.name !== "desktop" && info.project.name !== "android-phone", "desktop & android phone layout");

    const o = await request.newContext({ baseURL: BASE, storageState: "e2e-results/owner.json" });
    const stamp = `${Date.now().toString(36)}-${info.project.name}`;
    const parent = `Vault-${stamp}`;
    const partnerFolder = `${parent}/PartnerUI`;
    expect((await o.post("/api/fs/mkdir", { data: { parentPath: "", name: parent } })).ok()).toBeTruthy();
    expect((await o.post("/api/fs/mkdir", { data: { parentPath: parent, name: "PartnerUI" } })).ok()).toBeTruthy();

    const b1 = Buffer.from("hello world");
    const s1 = await o.post("/api/upload/sessions", { data: { destDir: partnerFolder, relativePath: "brief.txt", size: b1.length, mode: "chunks" } });
    expect(s1.ok()).toBeTruthy();
    const s1j = await s1.json();
    const p1 = await o.fetch(`/api/upload/sessions/${s1j.id}?chunk=0`, {
      method: "PUT",
      data: b1,
      headers: { "content-type": "application/octet-stream", "x-chunk-sha256": sha256(b1) },
    });
    expect(p1.ok()).toBeTruthy();
    expect((await o.post(`/api/upload/sessions/${s1j.id}/complete?conflict=keep_both`, { data: {} })).ok()).toBeTruthy();

    const b2 = Buffer.from("goodbye");
    const s2 = await o.post("/api/upload/sessions", { data: { destDir: partnerFolder, relativePath: "trashed-brief.txt", size: b2.length, mode: "chunks" } });
    expect(s2.ok()).toBeTruthy();
    const s2j = await s2.json();
    const p2 = await o.fetch(`/api/upload/sessions/${s2j.id}?chunk=0`, {
      method: "PUT",
      data: b2,
      headers: { "content-type": "application/octet-stream", "x-chunk-sha256": sha256(b2) },
    });
    expect(p2.ok()).toBeTruthy();
    expect((await o.post(`/api/upload/sessions/${s2j.id}/complete?conflict=keep_both`, { data: {} })).ok()).toBeTruthy();

    const pEmail = `partner-${stamp}@loom.test`;
    const pPass = "PartnerUiPass123!";
    const created = await o.post("/api/users", {
      data: {
        name: "Partner UI",
        email: pEmail,
        password: pPass,
        role: "FAMILY",
        homeRootPath: partnerFolder,
        storageQuotaBytes: null,
        canWrite: false,
        canDelete: false,
        canShare: false,
      },
    });
    expect(created.ok()).toBeTruthy();
    const partnerId = (await created.json()).user.id as string;

    const pCtx = await request.newContext({ baseURL: BASE });
    const signRes = await pCtx.post("/api/auth/sign-in/email", { data: { email: pEmail, password: pPass }, headers: { origin: BASE } });
    expect(signRes.ok()).toBeTruthy();
    const pFiles = await (await pCtx.get("/api/files?path=")).json();
    const briefNode = pFiles.children.find((c: { name: string }) => c.name === "brief.txt");
    expect(briefNode).toBeTruthy();
    await pCtx.post("/api/favorites", { data: { fileNodeId: briefNode.id, favorite: true } });
    expect((await o.post("/api/fs/trash", { data: { paths: [`${partnerFolder}/trashed-brief.txt`] } })).ok()).toBeTruthy();

    try {
      const partnerState = await pCtx.storageState();
      const bCtx = await browser.newContext({
        baseURL: BASE,
        storageState: partnerState,
        viewport: info.project.use.viewport,
      });
      const pPage = await bCtx.newPage();
      await pPage.goto("/files");
      await expect(pPage.getByText("brief.txt")).toBeVisible();
      await expect(pPage.getByText(parent)).toHaveCount(0);
      await expect(pPage.getByRole("button", { name: /^New$/i })).toHaveCount(0);

      const meter = pPage.locator("aside");
      if (await meter.isVisible()) {
        const meterText = await meter.textContent();
        expect(meterText ?? "").not.toMatch(/\bof \d+(\.\d+)?\s*(GB|TB)\b/i);
      }

      await pPage.goto("/trash");
      await expect(pPage.getByText("trashed-brief.txt")).toBeVisible();
      await expect(pPage.getByText(new RegExp(`deleted by ${OWNER.name}`, "i")).first()).toBeVisible();
      await expect(pPage.getByRole("button", { name: "Empty Trash" })).toHaveCount(0);
      await expect(pPage.getByRole("button", { name: "Delete forever" })).toHaveCount(0);

      const pOverflow = await pPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(pOverflow).toBeLessThanOrEqual(1);
      await pPage.screenshot({ path: `e2e-results/screens/${info.project.name}/partner-trash.png` });
      await pPage.goto("/health");
      await expect(pPage.getByText(/restricted to the server owner/i)).toBeVisible();
      await expect(pPage.getByText(/All files are healthy/i)).toHaveCount(0);

      await bCtx.close();

      await page.goto("/favorites");
      await expect(page.getByRole("button", { name: "My starred" })).toBeVisible();
      await expect(page.getByRole("button", { name: "All users' starred" })).toBeVisible();
      await expect(page.getByText("brief.txt")).toHaveCount(0);
      await page.getByRole("button", { name: "All users' starred" }).click();
      await expect(page.getByText("brief.txt")).toBeVisible();
      await expect(page.getByText(/★ Partner UI/i)).toBeVisible();

      const oOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(oOverflow).toBeLessThanOrEqual(1);
      await page.screenshot({ path: `e2e-results/screens/${info.project.name}/favorites-all-users.png` });
    } finally {
      await o.delete(`/api/users/${partnerId}`);
      await o.post("/api/fs/trash", { data: { paths: [parent] } }).catch(() => {});
      await pCtx.dispose();
      await o.dispose();
    }
  });
});
