import createClient from "openapi-fetch";
export type { Middleware as ApiMiddleware } from "openapi-fetch";
import type { components, paths } from "./schema.d.ts";

export function createApiClient({ baseUrl }: { baseUrl?: string } = {}) {
  return createClient<paths>({
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
}

export const api = createApiClient();

export type ApiContext = components["schemas"]["Context"];
export type ApiContextPage = components["schemas"]["ContextPage"];
export type ApiSession = components["schemas"]["Session"];
export type ApiServerMetrics = components["schemas"]["ServerMetrics"];
export type ApiRepositoryDiff = components["schemas"]["RepositoryDiff"];
export type ApiDiffMode = components["schemas"]["DiffMode"];
export type ApiCommitSummary = components["schemas"]["CommitSummary"];
export type ApiCommitList = components["schemas"]["CommitList"];
export type ApiChangedFile = components["schemas"]["ChangedFile"];
export type ApiFilePatch = components["schemas"]["FilePatch"];
export type ApiFileContents = components["schemas"]["FileContents"];
export type ApiReviewComment = components["schemas"]["ReviewComment"];
export type ApiCommentAuthor = components["schemas"]["CommentAuthor"];
export type ApiCommentReply = components["schemas"]["CommentReply"];
export type ApiReviewMark = components["schemas"]["ReviewMark"];
export type ApiCollectionResult = components["schemas"]["CollectionResult"];
export type ApiCollectionFailure = components["schemas"]["CollectionFailure"];
export type ApiPullRequest = components["schemas"]["PullRequest"];
export type ApiPublicPullRequest = components["schemas"]["PublicPullRequest"];
export type ApiPublicPullRequestFailure =
  components["schemas"]["PublicPullRequestFailure"];
export type ApiGitHubConnection = components["schemas"]["GitHubConnection"];
export type ApiGitHubRepository = components["schemas"]["GitHubRepository"];
export type ApiGitHubHistory = components["schemas"]["GitHubHistory"];
export type ApiGitHubHistoryPullRequest =
  components["schemas"]["GitHubHistoryPullRequest"];
export type ApiGitHubHistoryStates =
  components["schemas"]["GitHubHistoryStates"];
export type ApiGitHubHistoryOverview =
  components["schemas"]["GitHubHistoryOverview"];
export type ApiGitHubHistoryBin = components["schemas"]["GitHubHistoryBin"];
export type ApiGitHubHistoryOverviewRepository =
  components["schemas"]["GitHubHistoryOverviewRepository"];
export type ApiGitHubHistoryOpenPullRequest =
  components["schemas"]["GitHubHistoryOpenPullRequest"];
export type ApiNotificationPreferences =
  components["schemas"]["NotificationPreferences"];
export type ApiPushSettings = components["schemas"]["PushSettings"];
export type ApiPushDevice = components["schemas"]["PushDevice"];

export function errorDetail(error: unknown, fallback: string) {
  if (error instanceof Error) return error.message;
  return typeof error === "object" &&
    error !== null &&
    "detail" in error &&
    typeof error.detail === "string"
    ? error.detail
    : fallback;
}

export type ApiBootstrap = components["schemas"]["Bootstrap"];
export type ApiAccountToken = components["schemas"]["AccountToken"];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function readBootstrap(value: unknown): ApiBootstrap {
  if (!object(value)) throw new Error("Invalid server identity response");
  if (
    value.mode === "local" &&
    value.googleEnabled === false &&
    value.user === null &&
    value.csrfToken === null &&
    typeof value.collect === "boolean" &&
    (value.input === "checkout" ||
      value.input === "checkouts" ||
      value.input === "capture")
  )
    return {
      mode: "local",
      googleEnabled: false,
      user: null,
      csrfToken: null,
      collect: value.collect,
      input: value.input,
    };
  if (
    value.mode !== "remote" ||
    typeof value.googleEnabled !== "boolean" ||
    typeof value.signupEnabled !== "boolean" ||
    typeof value.passwordSignupEnabled !== "boolean" ||
    typeof value.publicPullRequests !== "boolean" ||
    typeof value.githubEnabled !== "boolean"
  )
    throw new Error("Invalid server identity response");
  const methods = {
    publicPullRequests: value.publicPullRequests,
    githubEnabled: value.githubEnabled,
    googleEnabled: value.googleEnabled,
    signupEnabled: value.signupEnabled,
    passwordSignupEnabled: value.passwordSignupEnabled,
  };
  if (value.user === null && value.csrfToken === null)
    return {
      mode: "remote",
      ...methods,
      user: null,
      csrfToken: null,
    };
  if (
    object(value.user) &&
    typeof value.user.id === "string" &&
    value.user.id.length > 0 &&
    typeof value.user.email === "string" &&
    value.user.email.length > 0 &&
    (value.user.method === "google" || value.user.method === "password") &&
    typeof value.user.admin === "boolean" &&
    typeof value.csrfToken === "string" &&
    value.csrfToken.length > 0
  )
    return {
      mode: "remote",
      ...methods,
      user: {
        id: value.user.id,
        email: value.user.email,
        method: value.user.method,
        admin: value.user.admin,
      },
      csrfToken: value.csrfToken,
    };
  throw new Error("Invalid server identity response");
}

export function readAccountToken(value: unknown): ApiAccountToken {
  if (
    !object(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    (value.purpose !== "collector" && value.purpose !== "api") ||
    typeof value.createdAt !== "number" ||
    !Number.isSafeInteger(value.createdAt) ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    (value.lastUsedAt !== null &&
      (typeof value.lastUsedAt !== "number" ||
        !Number.isSafeInteger(value.lastUsedAt)))
  )
    throw new Error("Invalid token response");
  return {
    id: value.id,
    name: value.name,
    purpose: value.purpose,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    lastUsedAt: value.lastUsedAt,
  };
}

export function readAccountTokens(value: unknown): ApiAccountToken[] {
  if (!object(value) || !Array.isArray(value.tokens))
    throw new Error("Invalid token response");
  return value.tokens.map(readAccountToken);
}

export function readCreatedToken(value: unknown): {
  token: ApiAccountToken;
  secret: string;
} {
  if (
    !object(value) ||
    typeof value.secret !== "string" ||
    value.secret.length === 0
  )
    throw new Error("Invalid token response");
  return { token: readAccountToken(value.token), secret: value.secret };
}

export type ApiConnectedAgent = components["schemas"]["ConnectedAgent"];
export type ApiOAuthRequest = components["schemas"]["OAuthRequest"];
export type ApiOAuthScope = components["schemas"]["OAuthScope"];

function oauthScopes(value: unknown): ApiOAuthScope[] | null {
  if (!Array.isArray(value)) return null;
  const scopes: ApiOAuthScope[] = [];
  for (const scope of value) {
    if (scope !== "reviews:read" && scope !== "comments:write") return null;
    scopes.push(scope);
  }
  return scopes;
}

function oauthHost(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function readConnectedAgents(value: unknown): ApiConnectedAgent[] {
  if (!object(value) || !Array.isArray(value.agents))
    throw new Error("Invalid connected agents response");
  return value.agents.map((agent: unknown) => {
    if (!object(agent)) throw new Error("Invalid connected agents response");
    const scopes = oauthScopes(agent.scopes);
    const host = oauthHost(agent.host);
    if (
      typeof agent.id !== "string" ||
      typeof agent.name !== "string" ||
      typeof agent.verified !== "boolean" ||
      host === undefined ||
      scopes === null ||
      typeof agent.createdAt !== "number" ||
      !Number.isSafeInteger(agent.createdAt) ||
      (agent.lastUsedAt !== null &&
        (typeof agent.lastUsedAt !== "number" ||
          !Number.isSafeInteger(agent.lastUsedAt)))
    )
      throw new Error("Invalid connected agents response");
    return {
      id: agent.id,
      name: agent.name,
      verified: agent.verified,
      host,
      scopes,
      createdAt: agent.createdAt,
      lastUsedAt: agent.lastUsedAt,
    };
  });
}

export function readOAuthRequest(value: unknown): ApiOAuthRequest {
  if (!object(value) || !object(value.client))
    throw new Error("Invalid authorization request");
  const scopes = oauthScopes(value.scopes);
  const host = oauthHost(value.client.host);
  if (
    typeof value.client.name !== "string" ||
    typeof value.client.verified !== "boolean" ||
    host === undefined ||
    typeof value.redirectHost !== "string" ||
    scopes === null
  )
    throw new Error("Invalid authorization request");
  return {
    client: {
      name: value.client.name,
      verified: value.client.verified,
      host,
    },
    redirectHost: value.redirectHost,
    scopes,
  };
}

/**
 * The address consent sends the browser to. Only http(s) URLs are followed,
 * so a response can never run script on this origin.
 */
export function readOAuthRedirect(value: unknown): string {
  if (!object(value) || typeof value.redirectTo !== "string")
    throw new Error("Invalid consent response");
  const target = new URL(value.redirectTo);
  if (target.protocol !== "https:" && target.protocol !== "http:")
    throw new Error("Invalid consent response");
  return target.href;
}
