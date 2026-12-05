import { createHash, randomBytes } from "node:crypto";
import { type APIRequestContext, type Page } from "@playwright/test";
import pg from "pg";
import { test as base } from "./fixtures.ts";
import {
  expect,
  startRemoteServer,
  type RemoteServer,
} from "./remote-fixtures.ts";

/**
 * Admin journeys need a server of their own: setup works once per database,
 * and Access changes who can join. Each worker starts one beside the shared
 * remote server, and the journeys run in order on it.
 */
const test = base.extend<object, { adminServer: RemoteServer }>({
  adminServer: [
    async ({ fixtureBuild: { serverBinary } }, use) => {
      if (!serverBinary) throw new Error("Missing diffx-server build");
      const { stop, ...server } = await startRemoteServer(serverBinary);
      try {
        await use(server);
      } finally {
        await stop();
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ adminServer }, use) => use(adminServer.origin),
});

test.describe.configure({ mode: "serial" });

const root = {
  email: "root.with.a.long.email.address@example.com",
  password: "admin-password-0001",
};
const memberPassword = "member-password-0001";

/**
 * Issues a setup link the way diffx-server does at startup: the secret's
 * SHA-256 replaces the pending setup row while no admin exists. Seeding the
 * row keeps this independent of where the server writes its own link.
 */
async function seedSetupLink({ origin, databaseUrl }: RemoteServer) {
  const secret = randomBytes(32).toString("base64url");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO admin_setup (token_hash, expires_at)
       VALUES ($1, now() + interval '1 hour')
       ON CONFLICT (singleton) DO UPDATE
       SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at`,
      [createHash("sha256").update(secret).digest("hex")],
    );
  } finally {
    await client.end();
  }
  return `${origin}/setup#t=${secret}`;
}

async function signUpMember(request: APIRequestContext, email: string) {
  const response = await request.post("/api/v2/auth/signup", {
    data: { email, password: memberPassword },
  });
  expect(response.status()).toBe(200);
}

async function signIn(
  page: Page,
  { email, password }: { email: string; password: string },
) {
  await page.goto("/signin");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
}

function accountRow(page: Page, email: string) {
  return page
    .getByRole("list", { name: "Members" })
    .getByRole("listitem")
    .filter({ has: page.getByText(email, { exact: true }) });
}

async function accountAction(page: Page, email: string, action: string) {
  await page.getByRole("button", { name: `Actions for ${email}` }).click();
  await page.getByRole("menuitem", { name: action }).click();
}

function adminNav(page: Page) {
  return page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("list", { name: "Admin" });
}

test("the setup link creates the first admin", async ({
  page,
  adminServer,
}) => {
  const setup = await seedSetupLink(adminServer);
  await page.goto(setup);
  // The secret leaves the address bar before any request.
  await expect(page).toHaveURL(/\/setup$/);
  await expect(
    page.getByRole("heading", { name: "Set up diffx" }),
  ).toBeVisible();
  const email = page.getByLabel("Email", { exact: true });
  await email.fill("root");
  await page.getByLabel("Password", { exact: true }).fill(root.password);
  await page.getByRole("button", { name: "Create admin" }).click();
  await expect(email).toBeVisible();
  expect(
    await email.evaluate(
      (field) =>
        field instanceof HTMLInputElement && field.validity.typeMismatch,
    ),
  ).toBe(true);
  await email.fill(root.email);
  await page.getByRole("button", { name: "Create admin" }).click();
  await expect(page).toHaveURL(/\/settings\/members$/);
  await expect(
    adminNav(page).getByRole("link", { name: "Members" }),
  ).toHaveAttribute("aria-current", "page");
  const self = accountRow(page, root.email);
  await expect(self.getByText("You")).toBeVisible();
  await expect(self.getByText("Admin")).toBeVisible();
  // Admins take no actions on themselves.
  await expect(
    page.getByRole("button", { name: `Actions for ${root.email}` }),
  ).toHaveCount(0);

  // The link works once.
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.goto(setup);
  await page.getByLabel("Email", { exact: true }).fill("other@example.com");
  await page.getByLabel("Password", { exact: true }).fill(root.password);
  await page.getByRole("button", { name: "Create admin" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "This setup link is invalid, expired or already used",
  );
});

test("members who are not admins have no Admin settings", async ({
  page,
  request,
}) => {
  await signUpMember(request, "member@example.com");
  await signIn(page, { email: "member@example.com", password: memberPassword });
  await page.goto("/settings/members");
  await expect(page).toHaveURL(/\/settings\/tokens$/);
  await expect(
    page.getByRole("heading", { name: "API tokens", level: 2 }),
  ).toBeVisible();
  await expect(adminNav(page)).toHaveCount(0);
  // The server answers its admin routes as if they did not exist.
  expect((await page.request.get("/api/v2/admin/accounts")).status()).toBe(404);
});

test("admins manage roles, access and recovery", async ({
  page,
  request,
  adminServer,
}) => {
  await signUpMember(request, "alice@example.com");
  await signIn(page, root);
  await page.goto("/settings/members");
  const alice = accountRow(page, "alice@example.com");
  await expect(alice).toContainText("Password");

  await accountAction(page, "alice@example.com", "Make admin");
  await expect(
    page.getByText("alice@example.com is now an admin."),
  ).toBeVisible();
  await expect(alice.getByText("Admin")).toBeVisible();

  // Reset links open the app, for admins and members alike.
  await accountAction(page, "alice@example.com", "Create reset link");
  const panel = page
    .getByRole("status")
    .filter({ hasText: "Send this reset link to alice@example.com" });
  await expect(panel).toContainText("It opens diffx");
  const resetLink = await panel.locator("pre").innerText();
  expect(resetLink.startsWith(`${adminServer.origin}/reset-password#t=`)).toBe(
    true,
  );

  await accountAction(page, "member@example.com", "Disable…");
  const disable = page.getByRole("dialog");
  await expect(disable).toContainText("Disable member@example.com?");
  await disable.getByRole("button", { name: "Disable account" }).click();
  await expect(
    accountRow(page, "member@example.com").getByText("Disabled"),
  ).toBeVisible();
  await accountAction(page, "member@example.com", "Enable");
  await expect(
    accountRow(page, "member@example.com").getByText("Disabled"),
  ).toHaveCount(0);

  await accountAction(page, "member@example.com", "Delete…");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete account" })
    .click();
  await expect(accountRow(page, "member@example.com")).toHaveCount(0);

  // alice sets her password from the link, then signs in as an admin.
  const other = await page.context().browser()?.newPage();
  if (!other) throw new Error("Missing browser");
  try {
    await other.goto(resetLink);
    await expect(other).toHaveURL(/\/reset-password$/);
    await expect(other.getByText("Choose a new password for")).toContainText(
      "alice@example.com",
    );
    await other.getByLabel("New password").fill("alice-admin-password-1");
    await other.getByRole("button", { name: "Set password" }).click();
    await expect(other.getByText("Your password is set")).toBeVisible();
    await other.getByRole("link", { name: "Sign in" }).click();
    await other.getByLabel("Email", { exact: true }).fill("alice@example.com");
    await other
      .getByLabel("Password", { exact: true })
      .fill("alice-admin-password-1");
    await other.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(other).toHaveURL(/\/$/);
    await other.goto(`${adminServer.origin}/settings/members`);
    await expect(
      other
        .getByRole("navigation", { name: "Settings sections" })
        .getByRole("list", { name: "Admin" }),
    ).toBeVisible();
  } finally {
    await other.close();
  }
});

test("admins invite members", async ({ page, request, adminServer }) => {
  await signIn(page, root);
  await page.goto("/settings/members");
  await adminNav(page).getByRole("link", { name: "Invites" }).click();
  await expect(page).toHaveURL(/\/settings\/invites$/);
  await expect(page.getByText("No invites yet.")).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill("dana@example.com");
  // Admins come from promoting members, never from invites.
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await page.getByRole("button", { name: "Create invite" }).click();
  const panel = page
    .getByRole("status")
    .filter({ hasText: "Send this invite link" });
  await expect(panel).toContainText("for dana@example.com, until");
  const link = await panel.locator("pre").innerText();
  const token = link.split(`${adminServer.origin}/invite#t=`)[1];
  expect(token).toBeTruthy();
  const lookup = await request.post("/api/v2/invites/lookup", {
    data: { token },
  });
  const invited: unknown = await lookup.json();
  expect(invited).toMatchObject({ email: "dana@example.com" });
  expect(invited).not.toHaveProperty("admin");

  const invite = page
    .getByRole("list", { name: "Sent invites" })
    .getByRole("listitem")
    .filter({ hasText: "dana@" });
  await expect(invite.getByText("Pending")).toBeVisible();
  await expect(invite.getByText("Admin")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Actions for dana@example.com" })
    .click();
  await page.getByRole("menuitem", { name: "Revoke…" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Revoke invite" })
    .click();
  await expect(invite.getByText("Revoked")).toBeVisible();
  await expect(panel).toHaveCount(0);
});

test("admins set who can join", async ({ page, playwright, adminServer }) => {
  // Signed out, as a visitor reads it.
  const visitor = await playwright.request.newContext({
    baseURL: adminServer.origin,
  });
  async function appBootstrap(): Promise<unknown> {
    const response = await visitor.get("/api/v2/bootstrap");
    return response.json();
  }
  try {
    await signIn(page, root);
    await page.goto("/settings/access");
    await expect(
      adminNav(page).getByRole("link", { name: "Access" }),
    ).toHaveAttribute("aria-current", "page");
    const signup = page.getByRole("checkbox", { name: "Open signup" });
    const password = page.getByRole("checkbox", { name: "Password signup" });
    const status = page.getByText("Settings saved.");
    const opened = await signup.isChecked();
    const passwords = await password.isChecked();

    await signup.click();
    await expect(status).toBeVisible();
    await expect(signup).toBeChecked({ checked: !opened });
    // Server replicas apply saved settings within moments.
    await expect.poll(appBootstrap).toMatchObject({ signupEnabled: !opened });

    await password.click();
    await expect(password).toBeChecked({ checked: !passwords });
    await expect.poll(appBootstrap).toMatchObject({
      signupEnabled: !opened,
      passwordSignupEnabled: !passwords,
    });

    // Saved settings survive a reload.
    await page.reload();
    await expect(signup).toBeChecked({ checked: !opened });
    await expect(password).toBeChecked({ checked: !passwords });
    await signup.click();
    await expect(signup).toBeChecked({ checked: opened });
    await password.click();
    await expect(password).toBeChecked({ checked: passwords });
  } finally {
    await visitor.dispose();
  }
});

test("admins set public pull request previews", async ({ page }) => {
  await signIn(page, root);
  await page.goto("/settings/access");
  const previews = page.getByRole("checkbox", { name: "Public pull requests" });
  const retention = page.getByRole("spinbutton", {
    name: "Public retention (days)",
  });
  const save = page.getByRole("button", { name: "Save public retention" });
  async function saved(action: () => Promise<void>) {
    const response = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v2/admin/settings" &&
        response.request().method() === "PUT",
    );
    await action();
    expect((await response).ok()).toBe(true);
  }
  const enabled = await previews.isChecked();
  const days = await retention.inputValue();

  await saved(() => previews.click());
  await expect(previews).toBeChecked({ checked: !enabled });

  // The browser refuses out-of-range days and the page explains why.
  await retention.fill("31");
  await save.click();
  await expect(
    page.getByText("Enter a whole number of days from 1 to 30."),
  ).toBeVisible();
  await expect(retention).toHaveAttribute("aria-invalid", "true");

  const next = days === "12" ? "13" : "12";
  await retention.fill(next);
  await expect(retention).toHaveAttribute("aria-invalid", "false");
  await saved(() => save.click());

  // Saved settings survive a reload.
  await page.reload();
  await expect(previews).toBeChecked({ checked: !enabled });
  await expect(retention).toHaveValue(next);
  await saved(() => previews.click());
  await expect(previews).toBeChecked({ checked: enabled });
  await retention.fill(days);
  await saved(() => save.click());
  await expect(retention).toHaveValue(days);
});

test("a password change signs the admin out", async ({ page }) => {
  await signIn(page, root);
  await page.goto("/settings/password");
  await page.getByLabel("Current password").fill("wrong-password-0000");
  await page.getByLabel("New password").fill("admin-password-0002");
  await page
    .getByRole("button", { name: "Change password and sign out" })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "Current password incorrect",
  );
  await page.getByLabel("Current password").fill(root.password);
  await page
    .getByRole("button", { name: "Change password and sign out" })
    .click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await signIn(page, { email: root.email, password: "admin-password-0002" });
  await page.goto("/settings/members");
  await expect(adminNav(page)).toBeVisible();
});
