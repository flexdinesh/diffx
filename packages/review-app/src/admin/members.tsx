import { api, errorDetail } from "@diffx/api";
import { useState } from "react";
import { ConfirmDialog } from "@diffx/ui/components/confirm-dialog";
import { ErrorState } from "@diffx/ui/components/error-state";
import { Badge } from "@diffx/ui/components/ui/badge";
import { useIdentity } from "../identity-context.tsx";
import { RowActions } from "../settings-layout.tsx";
import { OneTimeLink, date, prose, row, useList } from "./shared.tsx";

async function loadAccounts(signal: AbortSignal) {
  const { data, error } = await api.GET("/api/v2/admin/accounts", { signal });
  if (!data)
    throw new Error(errorDetail(error, "Unable to load members. Try again."));
  return data.accounts;
}

type Account = Awaited<ReturnType<typeof loadAccounts>>[number];
type Action = "promote" | "demote" | "enable" | "disable" | "delete" | "reset";
type Confirming = { kind: "disable" | "delete"; account: Account };
type ResetLink = { account: Account; url: string; expiresAt: number };

const done: Record<Exclude<Action, "reset">, (email: string) => string> = {
  promote: (email) => `${email} is now an admin.`,
  demote: (email) => `${email} is no longer an admin.`,
  enable: (email) => `${email} can sign in again.`,
  disable: (email) => `${email} is disabled.`,
  delete: (email) => `${email} is deleted.`,
};

function request(action: Action, accountId: string) {
  const params = { params: { path: { accountId } } };
  switch (action) {
    case "promote":
    case "demote":
      return api.PUT("/api/v2/admin/accounts/{accountId}/admin", {
        ...params,
        body: { admin: action === "promote" },
      });
    case "enable":
      return api.POST("/api/v2/admin/accounts/{accountId}/enable", params);
    case "disable":
      return api.POST("/api/v2/admin/accounts/{accountId}/disable", params);
    case "delete":
      return api.DELETE("/api/v2/admin/accounts/{accountId}", params);
    case "reset":
      return api.POST(
        "/api/v2/admin/accounts/{accountId}/password-reset",
        params,
      );
  }
}

/** Every account on the server, with role, access and recovery actions. */
export function AdminMembers() {
  const { state } = useIdentity();
  const self = state.status === "ready" ? state.bootstrap.user?.id : undefined;
  const accounts = useList(loadAccounts, "Unable to load members. Try again.");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [confirmError, setConfirmError] = useState("");
  const [reset, setReset] = useState<ResetLink | null>(null);
  async function apply(action: Action, account: Account) {
    setBusy(true);
    setError("");
    setStatus("");
    setConfirmError("");
    const failure = `Unable to ${action === "reset" ? "create a reset link for" : action} ${account.email}. Try again.`;
    try {
      const { data, error, response } = await request(action, account.id);
      if (!response.ok) throw new Error(errorDetail(error, failure));
      if (action === "reset") {
        if (!data) throw new Error(failure);
        setReset({ account, ...data });
      } else {
        setStatus(done[action](account.email));
        if (reset?.account.id === account.id) setReset(null);
      }
      setConfirming(null);
      accounts.reload();
    } catch (failed: unknown) {
      if (confirming) setConfirmError(errorDetail(failed, failure));
      else setError(errorDetail(failed, failure));
    } finally {
      setBusy(false);
    }
  }
  function choose(action: Action, account: Account) {
    if (action === "disable" || action === "delete") {
      setConfirmError("");
      setConfirming({ kind: action, account });
    } else void apply(action, account);
  }
  return (
    <>
      {reset && (
        <OneTimeLink
          title={`Send this reset link to ${reset.account.email}`}
          url={reset.url}
          onDismiss={() => setReset(null)}
        >
          It opens diffx, works once and expires{" "}
          {new Date(reset.expiresAt).toLocaleString()}. Setting a password signs
          out their browser sessions; API tokens remain active.
        </OneTimeLink>
      )}
      {accounts.error && (
        <ErrorState
          message={accounts.error}
          className="mb-4"
          touch
          onRetry={accounts.reload}
        />
      )}
      {error && <ErrorState message={error} className="mb-4" />}
      {accounts.items === null && !accounts.error && (
        <p className={prose} role="status">
          Loading members…
        </p>
      )}
      {accounts.items !== null && (
        <ul className="mb-4" aria-label="Members">
          {accounts.items.map((account) => (
            <li key={account.id} className={row}>
              <div className="min-w-0 wrap-anywhere">
                <span className="flex min-h-control-compact flex-wrap items-center gap-2">
                  <strong className="font-medium">{account.email}</strong>
                  {account.id === self && <Badge variant="status">You</Badge>}
                  {account.admin && (
                    <Badge variant="status" tone="accent">
                      Admin
                    </Badge>
                  )}
                  {account.disabled && (
                    <Badge variant="status" tone="warning">
                      Disabled
                    </Badge>
                  )}
                </span>
                <span className="mt-1 block text-sm text-muted">
                  {account.method === "google" ? "Google" : "Password"} · Joined{" "}
                  {date(account.createdAt)}
                </span>
              </div>
              {account.id !== self && (
                <RowActions
                  label={`Actions for ${account.email}`}
                  disabled={busy}
                  actions={[
                    {
                      label: account.admin ? "Remove admin" : "Make admin",
                      onSelect: () =>
                        choose(account.admin ? "demote" : "promote", account),
                    },
                    ...(account.method === "password"
                      ? [
                          {
                            label: "Create reset link",
                            onSelect: () => choose("reset", account),
                          },
                        ]
                      : []),
                    {
                      label: account.disabled ? "Enable" : "Disable…",
                      onSelect: () =>
                        choose(
                          account.disabled ? "enable" : "disable",
                          account,
                        ),
                    },
                    {
                      label: "Delete…",
                      separated: true,
                      onSelect: () => choose("delete", account),
                    },
                  ]}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-secondary" role="status">
        {status}
      </p>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={
          confirming?.kind === "delete"
            ? `Delete ${confirming.account.email}?`
            : `Disable ${confirming?.account.email ?? "account"}?`
        }
        description={
          confirming?.kind === "delete"
            ? "The account, its reviews, comments and API tokens are removed. This cannot be undone."
            : "The account is signed out everywhere and its API tokens are revoked. Enabling it later restores sign-in, not those tokens."
        }
        error={confirmError}
        confirmLabel={
          confirming?.kind === "delete" ? "Delete account" : "Disable account"
        }
        busyLabel={confirming?.kind === "delete" ? "Deleting…" : "Disabling…"}
        busy={busy}
        onConfirm={() => {
          if (confirming) void apply(confirming.kind, confirming.account);
        }}
      />
    </>
  );
}
