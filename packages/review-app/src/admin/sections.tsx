import { lazy, Suspense } from "react";
import { SettingsSection, SettingsSectionAbsent } from "../settings-layout.tsx";

// Only admins fetch the Admin sections' code.
const AdminMembers = lazy(() =>
  import("./members.tsx").then((module) => ({ default: module.AdminMembers })),
);
const AdminInvites = lazy(() =>
  import("./invites.tsx").then((module) => ({ default: module.AdminInvites })),
);
const AdminAccess = lazy(() =>
  import("./access.tsx").then((module) => ({ default: module.AdminAccess })),
);

function Loading({ children }: { children: string }) {
  return (
    <p className="mb-4 leading-copy text-secondary" role="status">
      {children}
    </p>
  );
}

/**
 * The Admin group of Settings: Members, Invites and Access. Absent for
 * members who are not admins, so those pages open the first section.
 */
export function AdminSettings({ admin }: { admin: boolean }) {
  if (!admin)
    return (
      <>
        <SettingsSectionAbsent id="members" />
        <SettingsSectionAbsent id="invites" />
        <SettingsSectionAbsent id="access" />
      </>
    );
  return (
    <>
      <SettingsSection
        id="members"
        description="Everyone with an account on this server. Admins also see these Admin settings."
      >
        <Suspense fallback={<Loading>Loading members…</Loading>}>
          <AdminMembers />
        </Suspense>
      </SettingsSection>
      <SettingsSection
        id="invites"
        description="Invite one person by email to join as a member."
      >
        <Suspense fallback={<Loading>Loading invites…</Loading>}>
          <AdminInvites />
        </Suspense>
      </SettingsSection>
      <SettingsSection
        id="access"
        description="Who can join and how, public pull request previews, and how long history is kept. Changes apply at once; existing accounts keep signing in."
      >
        <Suspense fallback={<Loading>Loading settings…</Loading>}>
          <AdminAccess />
        </Suspense>
      </SettingsSection>
    </>
  );
}
