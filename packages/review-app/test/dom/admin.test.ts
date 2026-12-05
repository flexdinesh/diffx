import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createElement, type ComponentType } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  IdentityProvider,
  IdentityStatus,
  useIdentity,
} from "../../src/identity-context.tsx";
import { AccountSettings } from "../../src/account.tsx";
import { Setup } from "../../src/admin/setup.tsx";
import type { SettingsSectionId } from "../../src/settings-layout.tsx";
import { json, requests, takeNavigations } from "./setup.ts";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  takeNavigations();
});

const csrfToken = "session-csrf";

function bootstrap({
  signedIn = true,
  admin = true,
  google = false,
}: { signedIn?: boolean; admin?: boolean; google?: boolean } = {}) {
  return {
    mode: "remote",
    publicPullRequests: false,
    githubEnabled: false,
    googleEnabled: google,
    signupEnabled: false,
    passwordSignupEnabled: false,
    user: signedIn
      ? {
          id: "account-a",
          email: "alice@example.com",
          method: "password",
          admin,
        }
      : null,
    csrfToken: signedIn ? csrfToken : null,
  };
}

const loadedSettings = {
  signup: true,
  passwordSignup: false,
  publicPullRequests: false,
  publicRetentionDays: 7,
  historyRetentionDays: 90,
};

type Handler = (
  request: Request,
) => Response | undefined | Promise<Response | undefined>;

/**
 * Serves an admin's settings: the account sections answer empty and the
 * Admin sections answer through `handler`, falling back to empty lists.
 */
function serve(
  handler: Handler = () => undefined,
  options: Parameters<typeof bootstrap>[0] = {},
) {
  requests(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v2/bootstrap") return json(bootstrap(options));
    if (path === "/api/v2/github/connection") return json({}, 404);
    if (path === "/api/v2/push") return json({}, 404);
    if (path === "/api/v2/account/tokens") return json({ tokens: [] });
    if (path === "/api/v2/account/agents") return json({ agents: [] });
    const handled = await handler(request);
    if (handled) return handled;
    if (path === "/api/v2/admin/accounts") return json({ accounts: [] });
    if (path === "/api/v2/admin/invites") return json({ invites: [] });
    if (path === "/api/v2/admin/settings") return json(loadedSettings);
    throw new Error(`Unexpected request: ${request.method} ${path}`);
  });
}

function mount(Page: ComponentType) {
  function Content() {
    const { state } = useIdentity();
    if (state.status !== "ready") return createElement(IdentityStatus);
    if (state.bootstrap.user && window.location.pathname === "/setup")
      return createElement("h1", null, "Signed in");
    return createElement(Page);
  }
  return render(createElement(IdentityProvider, null, createElement(Content)));
}

/** Account settings on the page the route names. */
function settings(section: SettingsSectionId | null) {
  window.history.replaceState(
    null,
    "",
    section ? `/settings/${section}` : "/settings",
  );
  return function Settings() {
    return createElement(AccountSettings, { section });
  };
}

function navLinks() {
  const nav = screen.getByRole("navigation", { name: "Settings sections" });
  return within(nav)
    .getAllByRole("link")
    .map((link) => link.textContent);
}

test("the Admin group follows the account sections for admins", async () => {
  serve();
  mount(settings("tokens"));
  const nav = await screen.findByRole("navigation", {
    name: "Settings sections",
  });
  const group = await within(nav).findByRole("list", { name: "Admin" });
  assert.deepEqual(
    within(group)
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href")]),
    [
      ["Members", "/settings/members"],
      ["Invites", "/settings/invites"],
      ["Access", "/settings/access"],
    ],
  );
  assert.deepEqual(navLinks(), [
    "API tokens",
    "Connected agents",
    "Password",
    "Members",
    "Invites",
    "Access",
  ]);
});

test("members who are not admins have no Admin group or admin requests", async () => {
  const requested: string[] = [];
  serve(
    (request) => {
      requested.push(new URL(request.url).pathname);
      return undefined;
    },
    { admin: false },
  );
  mount(settings("tokens"));
  await screen.findByRole("heading", { name: "API tokens" });
  await waitFor(() =>
    assert.deepEqual(navLinks(), [
      "API tokens",
      "Connected agents",
      "Password",
    ]),
  );
  assert.equal(screen.queryByText("Admin"), null);
  assert.deepEqual(requested, []);
});

test("members who are not admins leave Admin pages for the first section", async () => {
  serve(undefined, { admin: false });
  mount(settings("members"));
  await waitFor(() =>
    assert.equal(window.location.pathname, "/settings/tokens"),
  );
  assert.equal(screen.queryByRole("heading", { name: "Members" }), null);
});

test("members list badges and keep the signed-in admin's row without actions", async () => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  let accounts = [
    {
      id: "account-a",
      email: "alice@example.com",
      method: "password",
      admin: true,
      disabled: false,
      createdAt: 1,
    },
    {
      id: "account-b",
      email: "bob@example.com",
      method: "password",
      admin: false,
      disabled: false,
      createdAt: 2,
    },
    {
      id: "account-c",
      email: "carol@example.com",
      method: "google",
      admin: false,
      disabled: true,
      createdAt: 3,
    },
  ];
  serve(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/v2/admin/accounts")
      return json({ accounts: accounts });
    if (!pathname.startsWith("/api/v2/admin/accounts/")) return undefined;
    calls.push({
      method: request.method,
      path: pathname,
      body: request.method === "PUT" ? await request.json() : null,
    });
    assert.equal(request.headers.get("X-CSRF-Token"), csrfToken);
    if (pathname.endsWith("/password-reset"))
      return json(
        { url: "http://app.test/reset-password#t=reset", expiresAt: 5 },
        201,
      );
    if (request.method === "DELETE")
      accounts = accounts.filter((account) => account.id !== "account-b");
    return new Response(null, { status: 204 });
  });
  mount(settings("members"));
  const list = await screen.findByRole("list", { name: "Members" });
  const rows = within(list).getAllByRole("listitem");
  assert.match(rows[0]?.textContent ?? "", /alice@example\.com.*You.*Admin/);
  assert.match(rows[2]?.textContent ?? "", /carol@example\.com.*Disabled/);
  assert.equal(
    screen.queryByRole("button", { name: "Actions for alice@example.com" }),
    null,
  );

  fireEvent.click(
    screen.getByRole("button", { name: "Actions for bob@example.com" }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Make admin" }));
  await screen.findByText("bob@example.com is now an admin.");

  // Google accounts have no password to reset.
  fireEvent.click(
    screen.getByRole("button", { name: "Actions for carol@example.com" }),
  );
  await screen.findByRole("menuitem", { name: "Enable" });
  assert.equal(
    screen.queryByRole("menuitem", { name: "Create reset link" }),
    null,
  );
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });

  fireEvent.click(
    screen.getByRole("button", { name: "Actions for bob@example.com" }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Create reset link" }),
  );
  await screen.findByText("Send this reset link to bob@example.com");
  screen.getByText("http://app.test/reset-password#t=reset");

  fireEvent.click(
    screen.getByRole("button", { name: "Actions for bob@example.com" }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Delete account" }),
  );
  await screen.findByText("bob@example.com is deleted.");
  // Deleting the account drops its reset link.
  assert.equal(
    screen.queryByText("Send this reset link to bob@example.com"),
    null,
  );
  assert.deepEqual(calls, [
    {
      method: "PUT",
      path: "/api/v2/admin/accounts/account-b/admin",
      body: { admin: true },
    },
    {
      method: "POST",
      path: "/api/v2/admin/accounts/account-b/password-reset",
      body: null,
    },
    { method: "DELETE", path: "/api/v2/admin/accounts/account-b", body: null },
  ]);
  await waitFor(() =>
    assert.equal(
      within(screen.getByRole("list", { name: "Members" })).getAllByRole(
        "listitem",
      ).length,
      2,
    ),
  );
});

test("invites add members and post only the email", async () => {
  const created: { body: unknown; csrf: string | null }[] = [];
  serve(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== "/api/v2/admin/invites" || request.method !== "POST")
      return undefined;
    created.push({
      body: await request.json(),
      csrf: request.headers.get("X-CSRF-Token"),
    });
    return json(
      {
        invite: {
          id: "invite-1",
          email: "dana@example.com",
          status: "pending",
          createdAt: 1,
          expiresAt: 2,
          usedBy: null,
        },
        url: "http://app.test/invite#t=secret",
      },
      201,
    );
  });
  mount(settings("invites"));
  await screen.findByText("No invites yet.");
  // Admins come from promoting members, never from invites.
  assert.equal(screen.queryByRole("checkbox"), null);

  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "dana@example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create invite" }));
  await screen.findByText("Send this invite link");
  assert.deepEqual(created, [
    { body: { email: "dana@example.com" }, csrf: csrfToken },
  ]);
  screen.getByText(/It works once, for dana@example\.com, until/);
  assert.equal(screen.queryByText(/as an admin/), null);
});

test("a pending invite is revoked after confirming", async () => {
  let status = "pending";
  const revoked: string[] = [];
  serve((request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/v2/admin/invites")
      return json({
        invites: [
          {
            id: "invite-1",
            email: "dana@example.com",
            status,
            createdAt: 1,
            expiresAt: 2,
            usedBy: null,
          },
        ],
      });
    if (pathname === "/api/v2/admin/invites/invite-1") {
      revoked.push(request.method);
      status = "revoked";
      return new Response(null, { status: 204 });
    }
    return undefined;
  });
  mount(settings("invites"));
  fireEvent.click(
    await screen.findByRole("button", { name: "Actions for dana@example.com" }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Revoke…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Revoke invite" }));
  await screen.findByText("Revoked the invite for dana@example.com.");
  assert.deepEqual(revoked, ["DELETE"]);
  await screen.findByText("Revoked");
  assert.equal(
    screen.queryByRole("button", { name: "Actions for dana@example.com" }),
    null,
  );
});

type Saved = { body: unknown; csrf: string | null };

function serveSettings(save: (body: unknown) => Response) {
  const saved: Saved[] = [];
  serve(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== "/api/v2/admin/settings" || request.method !== "PUT")
      return undefined;
    const body: unknown = await request.json();
    saved.push({ body, csrf: request.headers.get("X-CSRF-Token") });
    return save(body);
  });
  return saved;
}

function checked(name: string) {
  return screen.getByRole("checkbox", { name }).getAttribute("aria-checked");
}

function retention(name = "Public retention (days)") {
  return screen.getByRole("spinbutton", { name });
}

function retentionValue(name?: string) {
  const input = retention(name);
  return input instanceof HTMLInputElement ? input.value : null;
}

test("access loads and each toggle saves every value", async () => {
  const saved = serveSettings((body) => json(body));
  mount(settings("access"));
  await screen.findByRole("checkbox", { name: "Open signup" });
  assert.equal(checked("Open signup"), "true");
  assert.equal(checked("Password signup"), "false");
  assert.equal(checked("Public pull requests"), "false");
  assert.equal(retentionValue(), "7");

  fireEvent.click(screen.getByRole("checkbox", { name: "Password signup" }));
  await screen.findByText("Settings saved.");
  assert.equal(checked("Password signup"), "true");

  fireEvent.click(screen.getByRole("checkbox", { name: "Open signup" }));
  await waitFor(() => assert.equal(checked("Open signup"), "false"));

  fireEvent.click(
    screen.getByRole("checkbox", { name: "Public pull requests" }),
  );
  await waitFor(() => assert.equal(checked("Public pull requests"), "true"));
  const rest = { publicRetentionDays: 7, historyRetentionDays: 90 };
  assert.deepEqual(saved, [
    {
      body: {
        signup: true,
        passwordSignup: true,
        publicPullRequests: false,
        ...rest,
      },
      csrf: csrfToken,
    },
    {
      body: {
        signup: false,
        passwordSignup: true,
        publicPullRequests: false,
        ...rest,
      },
      csrf: csrfToken,
    },
    {
      body: {
        signup: false,
        passwordSignup: true,
        publicPullRequests: true,
        ...rest,
      },
      csrf: csrfToken,
    },
  ]);
});

test("saving retention sends every value and shows the saved days", async () => {
  const saved = serveSettings((body) => json(body));
  mount(settings("access"));
  await screen.findByRole("spinbutton", { name: "Public retention (days)" });

  for (const days of [1, 30]) {
    fireEvent.change(retention(), { target: { value: String(days) } });
    fireEvent.click(
      screen.getByRole("button", { name: "Save public retention" }),
    );
    await waitFor(() => assert.equal(saved.length, days === 1 ? 1 : 2));
    await screen.findByText("Settings saved.");
    assert.equal(retentionValue(), String(days));
  }
  assert.deepEqual(
    saved.map((entry) => entry.body),
    [
      { ...loadedSettings, publicRetentionDays: 1 },
      { ...loadedSettings, publicRetentionDays: 30 },
    ],
  );
  assert.equal(saved[0]?.csrf, csrfToken);
});

test("retention outside 1 to 30 days is refused before saving", async () => {
  const saved = serveSettings((body) => json(body));
  mount(settings("access"));
  await screen.findByRole("spinbutton", { name: "Public retention (days)" });
  const message = "Enter a whole number of days from 1 to 30.";

  for (const value of ["0", "31", "2.5", ""]) {
    fireEvent.change(retention(), { target: { value } });
    assert.equal(retention().getAttribute("aria-invalid"), "false");
    fireEvent.click(
      screen.getByRole("button", { name: "Save public retention" }),
    );
    const alert = await screen.findByText(message);
    assert.equal(retention().getAttribute("aria-invalid"), "true");
    assert.ok(
      retention()
        .getAttribute("aria-describedby")
        ?.split(" ")
        .includes(alert.id),
    );
  }
  assert.deepEqual(saved, []);

  // Fixing the value clears the error.
  fireEvent.change(retention(), { target: { value: "14" } });
  assert.equal(screen.queryByText(message), null);
  assert.equal(retention().getAttribute("aria-invalid"), "false");
});

test("an unsaved retention edit survives a toggle save", async () => {
  const saved = serveSettings((body) => json(body));
  mount(settings("access"));
  await screen.findByRole("spinbutton", { name: "Public retention (days)" });
  fireEvent.change(retention(), { target: { value: "20" } });
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Public pull requests" }),
  );
  await screen.findByText("Settings saved.");
  assert.equal(retentionValue(), "20");
  assert.deepEqual(
    saved.map((entry) => entry.body),
    [{ ...loadedSettings, publicPullRequests: true }],
  );
});

test("access shows the saved values the server returns", async () => {
  // The server is the authority; the page shows what it saved.
  serveSettings(() =>
    json({
      signup: false,
      passwordSignup: false,
      publicPullRequests: true,
      publicRetentionDays: 3,
      historyRetentionDays: 365,
    }),
  );
  mount(settings("access"));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Password signup" }),
  );
  await screen.findByText("Settings saved.");
  assert.equal(checked("Open signup"), "false");
  assert.equal(checked("Password signup"), "false");
  assert.equal(checked("Public pull requests"), "true");
  assert.equal(retentionValue(), "3");
  assert.equal(retentionValue("History retention (days)"), "365");
});

test("history retention saves 30 to 365 days and refuses others", async () => {
  const saved = serveSettings((body) => json(body));
  mount(settings("access"));
  const name = "History retention (days)";
  await screen.findByRole("spinbutton", { name });
  assert.equal(retentionValue(name), "90");
  const message = "Enter a whole number of days from 30 to 365.";
  for (const value of ["29", "366", ""]) {
    fireEvent.change(retention(name), { target: { value } });
    fireEvent.click(
      screen.getByRole("button", { name: "Save history retention" }),
    );
    await screen.findByText(message);
    assert.equal(retention(name).getAttribute("aria-invalid"), "true");
  }
  assert.equal(saved.length, 0);
  fireEvent.change(retention(name), { target: { value: "365" } });
  assert.equal(screen.queryByText(message), null);
  fireEvent.click(
    screen.getByRole("button", { name: "Save history retention" }),
  );
  await screen.findByText("Settings saved.");
  assert.equal(retentionValue(name), "365");
  // The public retention form is untouched by the history form's error.
  assert.equal(retention().getAttribute("aria-invalid"), "false");
  assert.deepEqual(
    saved.map((entry) => entry.body),
    [{ ...loadedSettings, historyRetentionDays: 365 }],
  );
});

test("a failed save keeps the previous value and explains why", async () => {
  serveSettings(() =>
    json(
      { title: "Bad Request", status: 400, detail: "Settings refused" },
      400,
    ),
  );
  mount(settings("access"));
  fireEvent.click(await screen.findByRole("checkbox", { name: "Open signup" }));
  await screen.findByText("Settings refused");
  assert.equal(checked("Open signup"), "true");
  assert.equal(screen.queryByText("Settings saved."), null);
});

function serveSetup(
  handler: (request: Request) => Response | Promise<Response>,
  google = false,
) {
  requests((request) =>
    new URL(request.url).pathname === "/api/v2/bootstrap"
      ? json(bootstrap({ signedIn: false, google }))
      : handler(request),
  );
}

function openSetupLink() {
  window.history.replaceState(null, "", "/setup#t=setup-secret");
}

test("setup offers Google only when the server configures it", async () => {
  serveSetup((request) => {
    throw new Error(`Unexpected request: ${request.url}`);
  });
  openSetupLink();
  mount(Setup);
  await screen.findByRole("button", { name: "Create admin" });
  assert.equal(
    screen.queryByRole("button", { name: "Continue with Google" }),
    null,
  );
});

test("password setup submits the secret and opens Members signed in", async () => {
  const email = "admin.with.a.long.email.address@example.com";
  let body: unknown;
  serveSetup(async (request) => {
    assert.equal(new URL(request.url).pathname, "/api/v2/setup");
    // No session exists yet, so no CSRF token is sent.
    assert.equal(request.headers.get("X-CSRF-Token"), null);
    body = await request.json();
    return json(bootstrap());
  });
  openSetupLink();
  mount(Setup);
  const field = await screen.findByLabelText("Email", { exact: true });
  assert.equal(field.getAttribute("type"), "email");
  assert.equal(field.getAttribute("maxlength"), "254");
  assert.equal(screen.queryByLabelText("Username", { exact: true }), null);
  fireEvent.change(field, { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Password", { exact: true }), {
    target: { value: "admin-password-1234" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create admin" }));
  await waitFor(() =>
    assert.equal(window.location.pathname, "/settings/members"),
  );
  assert.deepEqual(body, {
    token: "setup-secret",
    email,
    password: "admin-password-1234",
  });
});

test("Google setup posts the link's secret and leaves for Google", async () => {
  const posted: { path: string; body: unknown }[] = [];
  serveSetup(async (request) => {
    posted.push({
      path: new URL(request.url).pathname,
      body: await request.json(),
    });
    return json({ authorizeUrl: "https://accounts.google.test/authorize" });
  }, true);
  openSetupLink();
  mount(Setup);
  // The password form stays beside Google, which is secondary.
  await screen.findByRole("button", { name: "Create admin" });
  const google = screen.getByRole("button", { name: "Continue with Google" });
  assert.equal(google.getAttribute("data-variant"), "outline");
  fireEvent.click(google);
  await waitFor(() => assert.equal(takeNavigations(), 1));
  assert.deepEqual(posted, [
    { path: "/api/v2/setup/google", body: { token: "setup-secret" } },
  ]);
  // The secret never stays in the address bar.
  assert.equal(window.location.hash, "");
});

test("a used setup link reports it instead of leaving", async () => {
  serveSetup(
    () => json({ title: "Not Found", status: 404, detail: "not found" }, 404),
    true,
  );
  openSetupLink();
  mount(Setup);
  fireEvent.click(
    await screen.findByRole("button", { name: "Continue with Google" }),
  );
  await screen.findByText(
    /This setup link is invalid, expired or already used/,
  );
  assert.equal(takeNavigations(), 0);
  fireEvent.change(screen.getByLabelText("Email", { exact: true }), {
    target: { value: "root@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password", { exact: true }), {
    target: { value: "admin-password-1234" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create admin" }));
  await waitFor(() =>
    assert.equal(
      screen.getAllByText(/This setup link is invalid, expired or already used/)
        .length,
      2,
    ),
  );
  assert.equal(window.location.pathname, "/setup");
});

test("setup without a link explains where to find one", async () => {
  serveSetup((request) => {
    throw new Error(`Unexpected request: ${request.url}`);
  });
  window.history.replaceState(null, "", "/setup");
  mount(Setup);
  await screen.findByText(/Open the setup link diffx-server wrote to its log/);
  assert.equal(screen.queryByRole("button", { name: "Create admin" }), null);
});
