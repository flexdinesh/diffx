import { EllipsisIcon } from "lucide-react";
import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LinkButton } from "@diffx/ui/components/link-button";
import { Button } from "@diffx/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@diffx/ui/components/ui/dropdown-menu";
import { navigate } from "./identity-context.tsx";

/**
 * Settings sections in nav order; each is its own page. The account's own
 * sections come first, then the Admin group only admins have.
 */
const sections = [
  { id: "tokens", title: "API tokens", group: "account" },
  { id: "agents", title: "Connected agents", group: "account" },
  { id: "github", title: "GitHub", group: "account" },
  { id: "notifications", title: "Notifications", group: "account" },
  { id: "password", title: "Password", group: "account" },
  { id: "members", title: "Members", group: "admin" },
  { id: "invites", title: "Invites", group: "admin" },
  { id: "access", title: "Access", group: "admin" },
] as const;

export type SettingsSectionId = (typeof sections)[number]["id"];

/** The path of one settings section's page. */
export const settingsPath = (id: SettingsSectionId) => `/settings/${id}`;

export const isSettingsPath = (path: string) =>
  path === "/settings" || path.startsWith("/settings/");

/** The section a settings path names; null for `/settings` and unknown pages. */
export function settingsSection(path: string): SettingsSectionId | null {
  const name = path.slice("/settings/".length);
  return sections.find((section) => section.id === name)?.id ?? null;
}

type Presence = "present" | "absent";

const SettingsContext = createContext<{
  current: SettingsSectionId | null;
  report: (id: SettingsSectionId, presence: Presence) => () => void;
} | null>(null);

/**
 * Settings pages: the account summary, a section nav marking the current
 * page, then that page's section. Every section stays mounted so sections can
 * share state, but only the current one shows. Sections report whether they
 * exist, since GitHub and Notifications stay absent on servers without them
 * and the Admin group for members who are not admins; the nav lists those
 * present, and `/settings`, unknown pages and absent sections open the first
 * section.
 */
export function SettingsLayout({
  section,
  header,
  children,
}: {
  section: SettingsSectionId | null;
  header: ReactNode;
  children: ReactNode;
}) {
  const scroller = useRef<HTMLElement>(null);
  const [known, setKnown] = useState<ReadonlyMap<SettingsSectionId, Presence>>(
    new Map(),
  );
  const report = useCallback((id: SettingsSectionId, presence: Presence) => {
    setKnown((ids) => new Map(ids).set(id, presence));
    return () =>
      setKnown((ids) => {
        const next = new Map(ids);
        next.delete(id);
        return next;
      });
  }, []);
  const present = useMemo(
    () => sections.filter((item) => known.get(item.id) === "present"),
    [known],
  );
  const account = present.filter((item) => item.group === "account");
  const admin = present.filter((item) => item.group === "admin");
  const missing = section === null || known.get(section) === "absent";
  useEffect(() => {
    if (!missing) return;
    const { search, hash } = window.location;
    navigate(`${settingsPath(sections[0].id)}${search}${hash}`, {
      replace: true,
    });
  }, [missing]);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [section]);
  const context = useMemo(
    () => ({ current: section, report }),
    [section, report],
  );
  return (
    <SettingsContext.Provider value={context}>
      <main ref={scroller} className="settings-scroll">
        <div className="settings-page">
          <div className="settings-header">{header}</div>
          <nav className="settings-nav" aria-label="Settings sections">
            <SectionLinks items={account} current={section} />
            {admin.length > 0 && (
              <>
                <p
                  id="settings-nav-admin"
                  className="settings-nav-label text-sm font-medium text-muted"
                >
                  Admin
                </p>
                <SectionLinks
                  items={admin}
                  current={section}
                  labelledBy="settings-nav-admin"
                />
              </>
            )}
          </nav>
          <div className="settings-content">{children}</div>
        </div>
      </main>
    </SettingsContext.Provider>
  );
}

/** One nav group's section links, marking the current page. */
function SectionLinks({
  items,
  current,
  labelledBy,
}: {
  items: readonly (typeof sections)[number][];
  current: SettingsSectionId | null;
  labelledBy?: string;
}) {
  return (
    <ul aria-labelledby={labelledBy}>
      {items.map((item) => (
        <li key={item.id}>
          <LinkButton
            variant="rail"
            size="sm"
            touch
            href={settingsPath(item.id)}
            aria-current={current === item.id ? "page" : undefined}
            onClick={(event) => {
              event.preventDefault();
              if (current !== item.id) navigate(settingsPath(item.id));
            }}
          >
            {item.title}
          </LinkButton>
        </li>
      ))}
    </ul>
  );
}

/**
 * One settings section: its title and what it is for beside its controls on
 * wide screens, stacked on narrow ones. Shown only on its own page.
 */
export function SettingsSection({
  id,
  description,
  children,
}: {
  id: SettingsSectionId;
  description: ReactNode;
  children: ReactNode;
}) {
  const context = useContext(SettingsContext);
  const report = context?.report;
  useEffect(() => report?.(id, "present"), [report, id]);
  const title = sections.find((section) => section.id === id)?.title;
  return (
    <section
      id={`settings-${id}`}
      className="settings-section"
      aria-labelledby={`${id}-title`}
      hidden={context !== null && context.current !== id}
    >
      <div>
        <h2 id={`${id}-title`} className="mb-2 text-md font-semibold">
          {title}
        </h2>
        <p className="leading-copy text-secondary">{description}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** Marks a section this server or account does not have, so its page redirects. */
export function SettingsSectionAbsent({ id }: { id: SettingsSectionId }) {
  const report = useContext(SettingsContext)?.report;
  useEffect(() => report?.(id, "absent"), [report, id]);
  return null;
}

/**
 * A row's quiet actions behind one ghost menu. Actions that remove something
 * confirm in a dialog after the menu closes; `separated` sets one apart.
 */
export function RowActions({
  label,
  disabled = false,
  actions,
}: {
  /** Names the trigger, such as “Actions for Laptop”. */
  label: string;
  disabled?: boolean;
  actions: { label: string; onSelect: () => void; separated?: boolean }[];
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            touch
            disabled={disabled}
            aria-label={label}
          />
        }
      >
        <EllipsisIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map((action) => (
          <Fragment key={action.label}>
            {action.separated && <DropdownMenuSeparator />}
            <DropdownMenuItem onClick={action.onSelect}>
              {action.label}
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
