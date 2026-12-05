import { useIdentity } from "../identity-context.tsx";
import {
  AuthPage,
  ContinueWithGoogle,
  CredentialForm,
  MethodSeparator,
  prose,
  useFragmentToken,
} from "../account.tsx";
import { settingsPath } from "../settings-layout.tsx";

const unusable =
  "This setup link is invalid, expired or already used. Open the newest setup link diffx-server wrote to its log; it writes a new one at each start until an admin exists.";

/**
 * Creates the first admin from the setup link diffx-server logged, with
 * Google when the server offers it or as a password account, then opens
 * the Admin settings.
 */
export function Setup() {
  const token = useFragmentToken("/setup");
  const { state } = useIdentity();
  const google = state.status === "ready" && state.bootstrap.googleEnabled;
  return (
    <AuthPage title="Set up diffx">
      {token ? (
        <>
          <p className={prose}>
            {google
              ? "Create the first admin with Google or as a password account. Admins manage members, invites and access in Settings."
              : "Create the first admin as a password account. Admins manage members, invites and access in Settings."}
          </p>
          {google && (
            <>
              <ContinueWithGoogle setup={token} notFound={unusable} secondary />
              <MethodSeparator />
            </>
          )}
          <CredentialForm
            path="/api/v2/setup"
            token={token}
            submitLabel="Create admin"
            failure="Unable to create the admin. Try again."
            notFound={unusable}
            next={settingsPath("members")}
          />
        </>
      ) : (
        <p className={prose}>
          Open the setup link diffx-server wrote to its log at startup. A
          restart writes a new one.
        </p>
      )}
    </AuthPage>
  );
}
