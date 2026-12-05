import { type Page } from "@playwright/test";
import { createApiClient, type ApiPublicPullRequest } from "@diffx/api";
import { expect, fileToggle, reviewedToggle, test } from "./fixtures.ts";

const statusPath = "/api/v2/public/pull-requests/flexdinesh/diffx/157";

async function fixtureContext(baseURL: string | undefined) {
  if (!baseURL) throw new Error("Missing test URL");
  const catalog = await createApiClient({ baseUrl: baseURL }).GET(
    "/api/v2/contexts",
  );
  const contextId = catalog.data?.contexts[0]?.id;
  if (!contextId) throw new Error("Missing fixture context");
  return contextId;
}

function preview(
  contextId: string | null,
  status: ApiPublicPullRequest["status"],
): ApiPublicPullRequest {
  return {
    fullName: "flexdinesh/diffx",
    number: 157,
    status,
    contextId,
    fetchedAt: contextId ? Date.now() - 60_000 : null,
    failure: null,
    pullRequest: {
      provider: "github",
      repositoryId: 1,
      fullName: "flexdinesh/diffx",
      number: 157,
      url: "https://github.com/flexdinesh/diffx/pull/157",
      title: "fix: allow cross-site page navigations on server and console",
      body: "",
      state: "merged",
      draft: false,
      author: { login: "flexdinesh", url: "https://github.com/flexdinesh" },
      baseRef: "main",
      headRef: "fix/cross-site-navigation",
      headRepository: "flexdinesh/diffx",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
    },
  };
}

/**
 * A remote server with previews on, signed out unless `signedIn`. The preview
 * fetches once, then serves the worker's fixture snapshot through the public
 * read routes, whose server disables comments. Returns the paths the page
 * requested.
 */
async function publicServer(
  page: Page,
  contextId: string,
  {
    ready = false,
    signedIn = false,
  }: { ready?: boolean; signedIn?: boolean } = {},
) {
  const requested: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/")) requested.push(`${request.method()} ${path}`);
  });
  await page.route("**/api/v2/bootstrap", (route) =>
    route.fulfill({
      json: {
        mode: "remote",
        publicPullRequests: true,
        githubEnabled: false,
        googleEnabled: false,
        signupEnabled: false,
        passwordSignupEnabled: false,
        user: signedIn
          ? {
              id: "account-a",
              email: "alice@example.com",
              method: "password",
              admin: false,
            }
          : null,
        csrfToken: signedIn ? "session-csrf" : null,
      },
    }),
  );
  let polls = 0;
  await page.route(`**${statusPath}`, (route) => {
    if (ready) return route.fulfill({ json: preview(contextId, "ready") });
    if (route.request().method() === "PUT")
      return route.fulfill({ json: preview(null, "fetching") });
    polls++;
    return route.fulfill({
      json: polls < 2 ? preview(null, "fetching") : preview(contextId, "ready"),
    });
  });
  await page.route("**/api/v2/public/contexts/**", async (route) => {
    const url = route
      .request()
      .url()
      .replace("/api/v2/public/contexts/", "/api/v2/contexts/");
    const response = await route.fetch({ url });
    const body: unknown = await response.json();
    // The public owner's comments capability is disabled server-side.
    const capabilities =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "capabilities")
        : undefined;
    const review =
      typeof capabilities === "object" && capabilities !== null
        ? Reflect.get(capabilities, "review")
        : undefined;
    if (typeof review === "object" && review !== null)
      Reflect.set(review, "comments", { state: "disabled" });
    await route.fulfill({ response, json: body });
  });
  return requested;
}

async function pasteAndOpen(page: Page) {
  await page.goto("/");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Review the diff. Hand the fixes to your agent.",
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open" }).click();
  await expect(
    page.getByText(/Enter a GitHub pull request link/),
  ).toBeVisible();
  await page
    .getByLabel("Pull request URL")
    .fill("github.com/flexdinesh/diffx/pull/157/files");
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page).toHaveURL(/\/flexdinesh\/diffx\/pull\/157$/);
}

async function expectReadOnlyPreview(page: Page, requested: string[]) {
  await expect(
    page.getByText(/^Read-only preview of a public pull request/),
  ).toBeVisible();
  // The snapshot's diff renders; on a phone the file tree is a closed drawer.
  await expect(fileToggle(page).first()).toBeVisible();
  await expect(reviewedToggle(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Copy review/ })).toHaveCount(
    0,
  );
  // Previews read only public routes; account data is never requested.
  expect(
    requested.filter(
      (entry) =>
        entry.includes("/api/v2/contexts") ||
        entry.endsWith("/api/v2/events") ||
        entry.includes("/comments") ||
        entry.includes("/review-marks"),
    ),
  ).toEqual([]);
}

test("a visitor pastes a public pull request link and reads its preview", async ({
  page,
  baseURL,
}) => {
  const requested = await publicServer(page, await fixtureContext(baseURL));
  await pasteAndOpen(page);
  await expect(
    page.getByText(/Fetching flexdinesh\/diffx from GitHub/),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: /#157 fix: allow cross-site page navigations/,
    }),
  ).toBeVisible();
  await expectReadOnlyPreview(page, requested);
  await expect(
    page.getByRole("banner").getByRole("link", { name: "Sign in" }),
  ).toHaveAttribute("href", "/signin");
});

test("a member pastes a pull request link into the review picker", async ({
  page,
  baseURL,
}) => {
  await publicServer(page, await fixtureContext(baseURL), {
    ready: true,
    signedIn: true,
  });
  await page.goto("/");
  await expect(
    page.getByRole("heading", { level: 1, name: "Reviews" }),
  ).toBeVisible();
  await page.keyboard.press("ControlOrMeta+K");
  const search = page.getByRole("combobox", { name: "Search reviews" });
  await expect(search).toHaveAttribute(
    "placeholder",
    "Search repositories, or paste a pull request link…",
  );
  await expect(
    page.getByRole("option", { name: /Open a pull request/ }),
  ).toBeVisible();
  await search.fill("github.com/flexdinesh/diffx/pull/157/files");
  const option = page.getByRole("option", { name: /flexdinesh\/diffx/ });
  await expect(option).toContainText("Preview");
  await search.press("Enter");
  await expect(page).toHaveURL(/\/flexdinesh\/diffx\/pull\/157$/);
  await expect(
    page.getByText(/^Read-only preview of a public pull request/),
  ).toBeVisible();
  await page.getByRole("banner").getByRole("link", { name: "Reviews" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Reviews" }),
  ).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the preview keeps the compact review layout", async ({
    page,
    baseURL,
  }) => {
    // Fetch polling is covered above; this case exercises the ready layout.
    const requested = await publicServer(page, await fixtureContext(baseURL), {
      ready: true,
    });
    await pasteAndOpen(page);
    await expectReadOnlyPreview(page, requested);
  });
});
