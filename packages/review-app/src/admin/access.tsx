import { api, errorDetail } from "@diffx/api";
import { useEffect, useState, type FormEvent } from "react";
import { ErrorState } from "@diffx/ui/components/error-state";
import { Button } from "@diffx/ui/components/ui/button";
import { Checkbox } from "@diffx/ui/components/ui/checkbox";
import { Input } from "@diffx/ui/components/ui/input";
import { prose } from "./shared.tsx";

async function loadSettings(signal: AbortSignal) {
  const { data, error } = await api.GET("/api/v2/admin/settings", { signal });
  if (!data)
    throw new Error(errorDetail(error, "Unable to load settings. Try again."));
  return data;
}

type Settings = Awaited<ReturnType<typeof loadSettings>>;

/** The settings each checkbox switches on and off. */
type Toggle = {
  [K in keyof Settings]: Settings[K] extends boolean ? K : never;
}[keyof Settings];

type Option = { key: Toggle; label: string; hint: string };

const joining: Option[] = [
  {
    key: "signup",
    label: "Open signup",
    hint: "When on, anyone can create an account. When off, only invited people can join.",
  },
  {
    key: "passwordSignup",
    label: "Password signup",
    hint: "When on, new accounts can join with an email and password, by signup or invite. When off, new accounts use Google; existing password accounts keep signing in.",
  },
];

const previews: Option = {
  key: "publicPullRequests",
  label: "Public pull requests",
  hint: "Let anyone, without signing in, open read-only previews of public GitHub pull requests. Signed-in members can always preview.",
};

/** A settings field holding a whole number of days within bounds. */
type RetentionField = {
  key: "publicRetentionDays" | "historyRetentionDays";
  label: string;
  submit: string;
  min: number;
  max: number;
  hint: string;
};

const publicRetention: RetentionField = {
  key: "publicRetentionDays",
  label: "Public retention (days)",
  submit: "Save public retention",
  min: 1,
  max: 30,
  hint: "Days a preview is kept after its last fetch. Applies to previews fetched after the change.",
};

const historyRetention: RetentionField = {
  key: "historyRetentionDays",
  label: "History retention (days)",
  submit: "Save history retention",
  min: 30,
  max: 365,
  hint: "Days pull request history is kept after a pull request's last event. People page back through History as far as it keeps.",
};

/** The whole number of days in `value`, or null outside `min` to `max`. */
function parseDays(value: string, min: number, max: number) {
  const days = Number(value);
  return value.trim() !== "" &&
    Number.isInteger(days) &&
    days >= min &&
    days <= max
    ? days
    : null;
}

/** One setting's checkbox, labelled, with its hint below. */
function ToggleField({
  option,
  checked,
  busy,
  onChange,
}: {
  option: Option;
  checked: boolean;
  busy: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = `setting-${option.key}`;
  return (
    <div>
      <div className="flex min-h-control items-center gap-2 max-md:min-h-touch pointer-coarse:min-h-touch">
        <Checkbox
          id={id}
          checked={checked}
          onCheckedChange={onChange}
          disabled={busy}
          aria-describedby={`${id}-hint`}
        />
        <label
          htmlFor={id}
          className="flex flex-1 items-center self-stretch font-medium"
        >
          {option.label}
        </label>
      </div>
      <p id={`${id}-hint`} className="mb-2 text-sm leading-copy text-secondary">
        {option.hint}
      </p>
    </div>
  );
}

/** Edits one retention; keeps an unsaved edit across other saves. */
function RetentionForm({
  field,
  saved,
  busy,
  onSave,
}: {
  field: RetentionField;
  saved: number;
  busy: boolean;
  onSave: (days: number) => Promise<boolean>;
}) {
  // An unsaved edit; null shows the saved value.
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const invalid = `Enter a whole number of days from ${field.min} to ${field.max}.`;
  const id = `setting-${field.key}`;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const days = parseDays(draft ?? String(saved), field.min, field.max);
    if (days === null) {
      setError(invalid);
      return;
    }
    if (await onSave(days)) setDraft(null);
  }
  return (
    <form
      className="account-form mt-2"
      onSubmit={(event) => void submit(event)}
    >
      <label htmlFor={id}>{field.label}</label>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={field.min}
        max={field.max}
        step={1}
        required
        touch
        className="max-w-32"
        value={draft ?? String(saved)}
        onChange={(event) => {
          setDraft(event.target.value);
          setError("");
        }}
        onInvalid={() => setError(invalid)}
        disabled={busy}
        aria-invalid={error !== ""}
        aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
      />
      <p id={`${id}-hint`} className="text-sm leading-copy text-secondary">
        {field.hint}
      </p>
      {error && (
        <p
          id={`${id}-error`}
          className="text-sm leading-copy text-error"
          role="alert"
        >
          {error}
        </p>
      )}
      <Button
        type="submit"
        variant="outline"
        touch
        className="mt-2 justify-self-start"
        disabled={busy}
        aria-busy={busy}
      >
        {field.submit}
      </Button>
    </form>
  );
}

/** Loads the settings and reloads them on demand. */
function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    loadSettings(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(errorDetail(cause, "Unable to load settings. Try again."));
      });
    return () => controller.abort();
  }, [attempt]);
  return {
    settings,
    setSettings,
    error,
    reload: () => setAttempt((value) => value + 1),
  };
}

const subheading = "mb-2 text-base font-semibold";

/**
 * Who can join and how, who can preview public pull requests, and how long
 * previews and history are kept. Every change saves all settings at once.
 */
export function AdminAccess() {
  const { settings, setSettings, error: loadError, reload } = useSettings();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  /** Saves every setting at once; resolves whether the server saved them. */
  async function save(next: Settings) {
    setBusy(true);
    setError("");
    setStatus("Saving…");
    try {
      const { data, error } = await api.PUT("/api/v2/admin/settings", {
        body: next,
      });
      if (!data)
        throw new Error(
          errorDetail(error, "Unable to save settings. Try again."),
        );
      setSettings(data);
      setStatus("Settings saved.");
      return true;
    } catch (failure: unknown) {
      setStatus("");
      setError(errorDetail(failure, "Unable to save settings. Try again."));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {loadError && (
        <ErrorState
          message={loadError}
          className="mb-4"
          touch
          onRetry={reload}
        />
      )}
      {settings === null && !loadError && (
        <p className={prose} role="status">
          Loading settings…
        </p>
      )}
      {settings !== null && (
        <div className="grid max-w-md gap-8">
          <div>
            <h3 className={subheading}>Who can join</h3>
            {joining.map((option) => (
              <ToggleField
                key={option.key}
                option={option}
                checked={settings[option.key]}
                busy={busy}
                onChange={(checked) =>
                  void save({ ...settings, [option.key]: checked })
                }
              />
            ))}
          </div>
          <div>
            <h3 className={subheading}>Public previews</h3>
            <ToggleField
              option={previews}
              checked={settings[previews.key]}
              busy={busy}
              onChange={(checked) =>
                void save({ ...settings, [previews.key]: checked })
              }
            />
            <RetentionForm
              field={publicRetention}
              saved={settings[publicRetention.key]}
              busy={busy}
              onSave={(days) =>
                save({ ...settings, [publicRetention.key]: days })
              }
            />
            <p className="mt-4 text-sm leading-copy wrap-anywhere text-muted">
              Needs the server&apos;s GitHub App and{" "}
              <code>DIFFX_SERVER_GITHUB_PUBLIC_INSTALLATION_ID</code>. Without{" "}
              <code>DIFFX_SERVER_CLIENT_IP_HEADER</code>, fetches are limited
              server-wide (30 per hour) instead of per visitor (5 per hour).
            </p>
          </div>
          <div>
            <h3 className={subheading}>History</h3>
            <RetentionForm
              field={historyRetention}
              saved={settings[historyRetention.key]}
              busy={busy}
              onSave={(days) =>
                save({ ...settings, [historyRetention.key]: days })
              }
            />
          </div>
          {error && <ErrorState message={error} />}
        </div>
      )}
      <p className="mt-4 text-secondary" role="status">
        {status}
      </p>
    </>
  );
}
