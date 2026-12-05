import { api, errorDetail } from "@diffx/api";
import { useState, type FormEvent } from "react";
import { ConfirmDialog } from "@diffx/ui/components/confirm-dialog";
import { ErrorState } from "@diffx/ui/components/error-state";
import { Badge } from "@diffx/ui/components/ui/badge";
import { Button } from "@diffx/ui/components/ui/button";
import { Input } from "@diffx/ui/components/ui/input";
import { RowActions } from "../settings-layout.tsx";
import { OneTimeLink, date, prose, row, useList } from "./shared.tsx";

async function loadInvites(signal: AbortSignal) {
  const { data, error } = await api.GET("/api/v2/admin/invites", { signal });
  if (!data)
    throw new Error(errorDetail(error, "Unable to load invites. Try again."));
  return data.invites;
}

type Invite = Awaited<ReturnType<typeof loadInvites>>[number];

const inviteStatus: Record<
  Invite["status"],
  { label: string; tone: "accent" | "success" | "neutral" }
> = {
  pending: { label: "Pending", tone: "accent" },
  used: { label: "Used", tone: "success" },
  expired: { label: "Expired", tone: "neutral" },
  revoked: { label: "Revoked", tone: "neutral" },
};

function inviteDetail(invite: Invite) {
  switch (invite.status) {
    case "pending":
      return `Expires ${new Date(invite.expiresAt).toLocaleString()}`;
    case "used":
      return invite.usedBy === null
        ? "Account deleted"
        : `Joined as ${invite.usedBy}`;
    case "expired":
      return `Expired ${date(invite.expiresAt)}`;
    case "revoked":
      return `Created ${date(invite.createdAt)}`;
  }
}

/** Invites people to join as members; admins come from Members. */
export function AdminInvites() {
  const invites = useList(loadInvites, "Unable to load invites. Try again.");
  const [email, setEmail] = useState("");
  const [created, setCreated] = useState<{
    invite: Invite;
    url: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState<Invite | null>(null);
  const [revokeError, setRevokeError] = useState("");
  const [status, setStatus] = useState("");
  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setStatus("");
    setCreated(null);
    try {
      const { data, error } = await api.POST("/api/v2/admin/invites", {
        body: { email },
      });
      if (!data)
        throw new Error(
          errorDetail(error, "Unable to create invite. Try again."),
        );
      setCreated(data);
      setEmail("");
      invites.reload();
    } catch (failure: unknown) {
      setError(errorDetail(failure, "Unable to create invite. Try again."));
    } finally {
      setBusy(false);
    }
  }
  async function revoke(invite: Invite) {
    setBusy(true);
    setRevokeError("");
    try {
      const { response, error } = await api.DELETE(
        "/api/v2/admin/invites/{inviteId}",
        { params: { path: { inviteId: invite.id } } },
      );
      if (!response.ok)
        throw new Error(
          errorDetail(error, "Unable to revoke invite. Try again."),
        );
      if (created?.invite.id === invite.id) setCreated(null);
      setRevoking(null);
      setStatus(`Revoked the invite for ${invite.email}.`);
      invites.reload();
    } catch (failure: unknown) {
      setRevokeError(
        errorDetail(failure, "Unable to revoke invite. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p className={prose}>
        They join with the Google account for that email or, while password
        signup is on, a password, whether or not signup is open. A link works
        once and expires after 48 hours; inviting an email again replaces its
        pending link. To make someone an admin, promote them in Members.
      </p>
      <form className="account-form mb-8" onSubmit={create}>
        <label htmlFor="invite-email">Email</label>
        <Input
          id="invite-email"
          type="email"
          autoComplete="off"
          required
          maxLength={254}
          placeholder="name@example.com"
          touch
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={busy}
        />
        {error && <ErrorState message={error} />}
        <Button
          type="submit"
          touch
          className="mt-2 justify-self-start"
          disabled={busy}
          aria-busy={busy}
        >
          Create invite
        </Button>
      </form>
      {created && (
        <OneTimeLink
          title="Send this invite link"
          url={created.url}
          onDismiss={() => setCreated(null)}
        >
          It works once, for {created.invite.email}, until{" "}
          {new Date(created.invite.expiresAt).toLocaleString()}.
        </OneTimeLink>
      )}
      <h3 className="mb-2 text-base font-semibold">Sent invites</h3>
      {invites.error && (
        <ErrorState
          message={invites.error}
          className="mb-4"
          touch
          onRetry={invites.reload}
        />
      )}
      {invites.items === null && !invites.error && (
        <p className={prose} role="status">
          Loading invites…
        </p>
      )}
      {invites.items !== null && invites.items.length === 0 && (
        <p className={prose}>No invites yet.</p>
      )}
      {invites.items !== null && invites.items.length > 0 && (
        <ul className="mb-4" aria-label="Sent invites">
          {invites.items.map((invite) => (
            <li key={invite.id} className={row}>
              <div className="min-w-0 wrap-anywhere">
                <strong className="flex min-h-control-compact items-center font-medium">
                  {invite.email}
                </strong>
                <span className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
                  <Badge
                    variant="status"
                    tone={inviteStatus[invite.status].tone}
                  >
                    {inviteStatus[invite.status].label}
                  </Badge>
                  {inviteDetail(invite)}
                </span>
              </div>
              {invite.status === "pending" && (
                <RowActions
                  label={`Actions for ${invite.email}`}
                  disabled={busy}
                  actions={[
                    {
                      label: "Revoke…",
                      onSelect: () => {
                        setRevokeError("");
                        setRevoking(invite);
                      },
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
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title={`Revoke invite for ${revoking?.email ?? "this email"}?`}
        description="The invite link stops working immediately. You can invite this email again."
        error={revokeError}
        confirmLabel="Revoke invite"
        busyLabel="Revoking…"
        busy={busy}
        onConfirm={() => {
          if (revoking) void revoke(revoking);
        }}
      />
    </>
  );
}
