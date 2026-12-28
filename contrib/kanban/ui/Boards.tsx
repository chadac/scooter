// The /boards view: kanban boards, each conversation a card.
//
// A board is a locked folder only kanban changes, and each of its stages a locked folder inside
// it, so a card's stage is the folder its conversation is filed in. /boards lists the boards;
// /boards/<folderId> shows one, with the chat of the open card beside it. Boards and stages come
// from /kanban/user/boards. Each lane shows its most recent cards, more as it scrolls, read
// with POST /kanban/user/boards/<id>/cards and again when kanban pushes a change to them. Moving a card files the
// conversation in the stage, then tells it as the user.
import { type ComponentProps, type CSSProperties, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DropdownMenu } from "radix-ui";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  GitPullRequest,
  Inbox,
  Lock,
  MessageCircleQuestion,
  MoreHorizontal,
  Pencil,
  Plus,
  ShieldCheck,
  Tag as TagIcon,
  Trash2,
  X,
} from "lucide-react";
import {
  ApprovalsPanel,
  Button,
  ChatPanel,
  cn,
  contribFetch,
  conversationApi,
  ConversationRuntime,
  EmptyState,
  ErrorState,
  inputClass,
  LinkStateIcon,
  linkStateLabel,
  moveToFolder,
  newConversation,
  openConversation,
  openInChat,
  send,
  SessionPanel,
  setThreadInUrl,
  Spinner,
  StatusDot,
  threadInUrl,
  useContribChanges,
  useConversations,
  useFolders,
  useOpenConversation,
  usePendingApprovals,
  useSidebarSearch,
  useTouchDrag,
  useViewRoute,
  type ViewConversation,
  type ViewFolder,
} from "@/src/contrib/sdk";
import { CardDetails, PriorityMark } from "./Details.js";

type CardTab = "chat" | "details" | "session" | "approvals";
const CARD_TABS: Array<[CardTab, string]> = [
  ["chat", "Chat"],
  ["details", "Details"],
  ["session", "Session"],
  ["approvals", "Approvals"],
];

/** A card; a long press lifts it over the stage overlay on touch, as the HTML5 drag does for the mouse. */
function CardItem({
  cardId,
  touchEnabled,
  onTouchDrop,
  onTouchLift,
  ...props
}: ComponentProps<"li"> & {
  cardId: string;
  touchEnabled: boolean;
  onTouchDrop: (column: string) => void;
  onTouchLift: (lifted: boolean) => void;
}) {
  const touch = useTouchDrag({
    payload: () => cardId,
    enabled: touchEnabled,
    onLiftChange: onTouchLift,
    onDrop: (_, target) => {
      const column = target.dataset.column;
      if (column) onTouchDrop(column);
    },
  });
  return <li {...props} {...touch} />;
}

/**
 * While a card is lifted by touch: every stage as a box, top to bottom, to drop it on. The list
 * scrolls (and auto-scrolls at its edges) when the stages don't fit; anywhere else cancels.
 */
export function StageDropOverlay({
  title,
  stages,
}: {
  title: string;
  stages: Array<{ id: string; label: string; count: number; here: boolean; gates: string[] }>;
}) {
  // On the body: the board's own stacking context would leave the tab bar painted over it.
  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex flex-col gap-3 bg-black/45 select-none [-webkit-touch-callout:none] p-3.5 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(0.875rem,env(safe-area-inset-bottom))]"
      data-testid="kanban-stage-overlay"
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background shadow-2xl">
        <p className="truncate px-4 pt-3 pb-1.5 text-xs tracking-wide text-muted-foreground uppercase">Move “{title}” to…</p>
        <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-3 pb-3">
          {stages.map((s) => (
            <li
              key={s.id}
              data-testid="kanban-stage-drop"
              data-column={s.id}
              data-drop-target={s.here ? undefined : "stage"}
              className={cn(
                "group flex min-h-16 shrink-0 items-center justify-between gap-3 rounded-xl border-2 border-dashed bg-card px-4 py-2.5 font-semibold transition-transform",
                s.here && "border-solid opacity-55",
                "data-[drop-hover=true]:scale-[1.02] data-[drop-hover=true]:border-solid data-[drop-hover=true]:border-primary data-[drop-hover=true]:bg-accent",
              )}
            >
              <span className="truncate">{s.label}</span>
              <span className="shrink-0 text-end text-xs font-normal text-muted-foreground">
                {s.here ? (
                  "here now"
                ) : (
                  <>
                    <span className="group-data-[drop-hover=true]:hidden">
                      {s.count === 1 ? "1 card" : `${s.count} cards`}
                      {s.gates.length > 0 && ` · gate: ${s.gates.join(", ")}`}
                    </span>
                    <span className="hidden group-data-[drop-hover=true]:inline">release to move</span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div
        data-testid="kanban-stage-cancel"
        data-drop-target="cancel"
        className="flex h-12 shrink-0 items-center justify-center rounded-xl border-2 border-dashed border-white/70 bg-neutral-900 font-semibold text-white data-[drop-hover=true]:border-transparent data-[drop-hover=true]:bg-red-600/85"
      >
        Drop here to cancel
      </div>
    </div>,
    document.body,
  );
}

/** The card panel's tabs: its chat, its card, and the chat page's Session and Approvals. */
function CardTabs({ shown, open, select }: { shown: CardTab; open: boolean; select: (t: CardTab) => void }) {
  const pending = usePendingApprovals();
  return (
    <div role="tablist" aria-label="Card" className="flex gap-1 self-stretch overflow-x-auto">
      {CARD_TABS.map(([t, label]) => (
        <button
          key={t}
          type="button"
          role="tab"
          data-testid={`kanban-tab-${t}`}
          aria-selected={shown === t}
          disabled={t !== "chat" && !open}
          onClick={() => select(t)}
          className={cn(
            "-mb-px flex shrink-0 items-center gap-1 border-b-2 px-2 py-2 disabled:opacity-50",
            shown === t ? "border-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
          {t === "approvals" && pending > 0 && (
            <span
              data-testid="kanban-approvals-count"
              className="inline-flex min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 text-xs font-semibold text-white dark:bg-destructive/60"
            >
              {pending}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

interface Stage {
  id: string;
  label: string;
  position: number;
}

interface Tag {
  id: string;
  name: string;
  color: string;
  position: number;
}

/** A note the user writes for every agent on the board; each gets it as a skill. */
interface Skill {
  id: string;
  name: string;
  body: string;
  position: number;
}

/** A check a card must pass as its agent moves it out of `stage` (`leave`) or into it (`enter`). */
interface Gate {
  id: string;
  /** The stage's id. */
  stage: string;
  direction: "leave" | "enter";
  kind: "approval" | "prompt";
  name: string;
  position: number;
  /** prompt: what the agent must do, and what counts as passing. */
  prompt: string;
  /** prompt: the id of a board skill it follows, or "". */
  skill: string;
  /** Who last set what it checks: "user", or "agent:<conversation id>" for an agent's kanban_set_gate. */
  added_by?: string;
}

/** Whether an agent set the gate; it is the user's once they change what it checks. */
export const setByAgent = (g: { added_by?: string }) => (g.added_by ?? "").startsWith("agent:");

interface BoardRow {
  folder: string;
  stages: Stage[];
  tags: Tag[];
  skills?: Skill[];
  gates?: Gate[];
}

interface CardRow {
  column: string;
  position: number;
  note: string;
  updated_by: "agent" | "user";
  updated_at: string;
}

/** A card this one waits on; done means in the last stage. */
interface BlockerRow {
  id: string;
  title: string;
  stage: string;
  done: boolean;
}

interface CardView {
  card: CardRow | null;
  blockers?: BlockerRow[];
  // Ids from any board; only this board's show.
  tags?: string[];
  priority?: string;
  /** Ids of the approval gates the agent asked the user for. */
  awaiting?: string[];
}

const CARD_MIME = "application/x-scooter-kanban-card";
const MAX_CARD_TAGS = 5;
// As kanban's boards.py allows.
const MAX_BOARD_SKILLS = 10;
const MAX_SKILL_NAME_CHARS = 60;
const MAX_SKILL_CHARS = 4000;
const MAX_BOARD_GATES = 20;
const MAX_GATE_NAME_CHARS = 60;
const MAX_GATE_PROMPT_CHARS = 4000;
/** What a gate of each kind is called until the user names it. */
const GATE_NAMES: Record<Gate["kind"], string> = { approval: "Your approval", prompt: "" };
// `tagging` while the Details tab's tag field is open.
const DETAILS_TAGS = "details";
// Cards a lane shows at first, and adds per scroll.
const LANE_PAGE = 50;
const MAX_READ_CARDS = 200;
// Scrolling this close to a lane's end shows its next page.
const SCROLL_SLACK_PX = 200;
// The card panel: its narrowest, and the board it always leaves showing.
const CHAT_MIN_PX = 320;
const BOARD_MIN_PX = 280;
const CHAT_WIDTH_KEY = "kanban.chatWidth";

// Literal class strings, so Tailwind sees each palette key's classes.
const TAG_CLASS: Record<string, string> = {
  gray: "bg-zinc-500/15 text-zinc-700 dark:text-zinc-300",
  red: "bg-red-500/15 text-red-700 dark:text-red-300",
  orange: "bg-orange-500/15 text-orange-700 dark:text-orange-300",
  yellow: "bg-yellow-500/20 text-yellow-800 dark:text-yellow-200",
  green: "bg-green-500/15 text-green-700 dark:text-green-300",
  teal: "bg-teal-500/15 text-teal-700 dark:text-teal-300",
  blue: "bg-blue-500/15 text-blue-700 dark:text-blue-300",
  purple: "bg-purple-500/15 text-purple-700 dark:text-purple-300",
};
const TAG_COLORS = Object.keys(TAG_CLASS);

function TagChip({ tag, onRemove }: { tag: Tag; onRemove?: () => void }) {
  return (
    <span
      data-testid="kanban-tag"
      className={cn(
        "inline-flex max-w-full items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium",
        TAG_CLASS[tag.color] ?? TAG_CLASS.gray,
      )}
    >
      <span className="truncate">{tag.name}</span>
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove ${tag.name}`}
          // Keep focus in the field; the button unmounts on click.
          onMouseDown={(e) => e.preventDefault()}
          className="-me-0.5 rounded-sm px-0.5 leading-none opacity-70 hover:opacity-100"
          onClick={onRemove}
        >
          <X aria-hidden className="size-3" />
        </button>
      )}
    </span>
  );
}

type TagOption = { tag: Tag; name?: undefined } | { tag?: undefined; name: string };

/** The first palette color the fewest tags have, as kanban picks one for a new tag. */
const pickColor = (used: string[]) =>
  TAG_COLORS.reduce((best, c) => (used.filter((u) => u === c).length < used.filter((u) => u === best).length ? c : best));

/**
 * A card's tags as removable chips, with a field that filters the board's tags to add.
 *
 * Changes stay here until the field closes, then `commit` gets them once: the kept ids,
 * and the names of tags to make.
 */
function TagInput({
  tags,
  chosen,
  commit,
  close,
}: {
  tags: Tag[];
  chosen: Tag[];
  commit(ids: string[], create: string[]): void;
  close(): void;
}) {
  const [picked, setPicked] = useState(chosen);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  // Every way of closing unmounts the field, so commit then.
  const latest = useRef({ picked, commit });
  latest.current = { picked, commit };
  const initial = useRef(chosen.map((t) => t.id).join(","));
  useEffect(
    () => () => {
      const { picked, commit } = latest.current;
      if (picked.map((t) => t.id).join(",") === initial.current) return;
      commit(
        picked.filter((t) => !isNew(t.id)).map((t) => t.id),
        picked.filter((t) => isNew(t.id)).map((t) => t.name),
      );
    },
    [],
  );
  const ids = picked.map((t) => t.id);
  const q = query.trim().toLowerCase();
  const full = picked.length >= MAX_CARD_TAGS;
  const named = (name: string) => [...tags, ...picked].some((t) => t.name.toLowerCase() === name);
  const options: TagOption[] = full
    ? []
    : [
        ...tags.filter((t) => !ids.includes(t.id) && t.name.toLowerCase().includes(q)).map((tag) => ({ tag })),
        ...(q && !named(q) ? [{ name: query.trim() }] : []),
      ];
  const at = Math.min(active, options.length - 1);
  const pick = (o: TagOption) => {
    setQuery("");
    setActive(0);
    const used = [...tags, ...picked.filter((t) => isNew(t.id))].map((t) => t.color);
    setPicked((p) => [...p, o.tag ?? { id: `${NEW}${o.name}`, name: o.name, color: pickColor(used), position: 0 }]);
  };
  const drop = (id: string) => setPicked((p) => p.filter((t) => t.id !== id));
  return (
    <div
      className="mt-1"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close();
      }}
    >
      <div data-testid="kanban-tag-input" className="flex flex-wrap items-center gap-1 rounded-md border border-input bg-background p-1">
        {picked.map((t) => (
          <TagChip key={t.id} tag={t} onRemove={() => drop(t.id)} />
        ))}
        <input
          autoFocus
          role="combobox"
          aria-label="Add a tag"
          aria-expanded={options.length > 0}
          aria-controls={listId}
          aria-activedescendant={options.length > 0 ? `${listId}-${at}` : undefined}
          className="min-w-16 flex-1 bg-transparent px-1 text-xs outline-none"
          placeholder={full ? `${MAX_CARD_TAGS} tags at most` : "Add a tag…"}
          value={query}
          onChange={(e) => {
            setQuery(e.currentTarget.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const by = e.key === "ArrowDown" ? 1 : -1;
              setActive((at + by + options.length) % Math.max(options.length, 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (options[at]) pick(options[at]);
            } else if (e.key === "Escape") {
              close();
            } else if (e.key === "Backspace" && !query && ids.length) {
              drop(ids[ids.length - 1]);
            }
          }}
        />
      </div>
      {options.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Tags" className="mt-1 max-h-48 overflow-y-auto rounded-md border bg-popover p-1 shadow-md">
          {options.map((o, i) => (
            <li
              key={o.tag?.id ?? "create"}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === at}
              // Keep focus in the field, so the click lands before blur closes it.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o)}
              className={cn("cursor-pointer rounded px-1.5 py-1 text-xs", i === at && "bg-accent")}
            >
              {o.tag ? <TagChip tag={o.tag} /> : <>Create “{o.name}”</>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function updatedLine(card: CardRow | null | undefined): string {
  return card ? `${card.updated_by === "agent" ? "Agent" : "You"} · ${ago(card.updated_at)}` : "No status yet";
}

function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

/** A lane's `limit` most recent cards, in board order. */
export function pageLane<C extends { id: string; lastActivityAt: number }>(
  lane: C[],
  limit: number,
  recent: (c: C) => number,
  position: (id: string) => number,
): C[] {
  return [...lane]
    .sort((a, b) => recent(b) - recent(a))
    .slice(0, limit)
    .sort((a, b) => position(a.id) - position(b.id) || b.lastActivityAt - a.lastActivityAt);
}

/** Something on the board waiting on the user. */
export interface Todo {
  kind: "approval" | "question" | "review";
  /** The card's conversation id. */
  id: string;
  title: string;
  /** The gates to approve, or the PR's title. */
  detail: string;
  /** The PR or MR to review. */
  url?: string;
  /** The PR or MR's open/draft/merged/closed, when its forge has reported it. */
  state?: string;
}

const REVIEWABLE = new Set(["pull_request", "merge_request"]);

/**
 * What the board waits on the user for: approvals the agents asked for, then agents waiting on
 * an answer, then PRs and MRs on cards short of the last stage. Newest first within each.
 */
export function userTodos(
  convs: Array<Pick<ViewConversation, "id" | "title" | "lastActivityAt" | "dot" | "links">>,
  { done, awaiting }: { done(id: string): boolean; awaiting(id: string): string[] },
): Todo[] {
  const recent = [...convs].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const approvals = recent.flatMap((c): Todo[] => {
    const gates = awaiting(c.id);
    return gates.length ? [{ kind: "approval", id: c.id, title: c.title, detail: gates.join(", ") }] : [];
  });
  const questions = recent.flatMap((c): Todo[] =>
    c.dot === "question" ? [{ kind: "question", id: c.id, title: c.title, detail: "Waiting on your answer" }] : [],
  );
  const reviews = recent.flatMap((c): Todo[] => {
    if (done(c.id)) return [];
    const seen = new Set<string>();
    return c.links.flatMap((l): Todo[] => {
      if (!REVIEWABLE.has(l.resourceType) || !l.url || seen.has(l.url)) return [];
      seen.add(l.url);
      return [{ kind: "review", id: c.id, title: c.title, detail: l.title || l.url, url: l.url, state: l.state }];
    });
  });
  return [...approvals, ...questions, ...reviews];
}

/** A position strictly between two neighbours; either may be missing. */
/**
 * The gates a move from stage `from` to `to` passes, as the broker counts them: the
 * leaving gates of every stage it leaves behind and the entering gates of every stage it
 * enters, so a jump past a stage owes that stage's too. A move back, or within a stage,
 * passes none.
 */
export function gatesOnTheWay<G extends { stage: string; direction?: "leave" | "enter" }>(
  stages: Array<{ id: string }>,
  gates: G[],
  from: string,
  to: string,
): G[] {
  const at = stages.findIndex((s) => s.id === from);
  const until = stages.findIndex((s) => s.id === to);
  if (at < 0 || until <= at) return [];
  const left = new Set(stages.slice(at, until).map((s) => s.id));
  const entered = new Set(stages.slice(at + 1, until + 1).map((s) => s.id));
  return gates.filter((g) => (g.direction === "enter" ? entered : left).has(g.stage));
}

function between(before?: number, after?: number): number {
  if (before === undefined && after === undefined) return 0;
  if (before === undefined) return after! - 1;
  if (after === undefined) return before + 1;
  return (before + after) / 2;
}

interface BoardsReply {
  boards: BoardRow[];
  folder?: string;
}

/** A failed kanban call; `status` tells a refusal (4xx) from a partial save (5xx). */
class CallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A board's stages, tags and skills while Edit board is open; new ones have ids from `newId`. */
interface Draft {
  stages: Stage[];
  tags: Tag[];
  skills: Skill[];
  gates: Gate[];
}

const NEW = "new:";
let made = 0;
const newId = () => `${NEW}${++made}`;
const isNew = (id: string) => id.startsWith(NEW);

/** The PUT body saving a draft: the board's stages, tags and skills as they should end up. */
const draftBody = ({ stages, tags, skills, gates }: Draft) => ({
  stages: stages.map((s) => (isNew(s.id) ? { name: s.label } : { id: s.id, name: s.label })),
  tags: tags.map((t) => (isNew(t.id) ? { name: t.name, color: t.color } : { id: t.id, name: t.name, color: t.color })),
  skills: skills.map((k) => (isNew(k.id) ? { name: k.name, body: k.body } : { id: k.id, name: k.name, body: k.body })),
  // A gate goes with its stage, and a new stage gets gates once saved.
  gates: gates
    .filter((g) => stages.some((s) => s.id === g.stage && !isNew(s.id)))
    .map(({ id, stage, direction, kind, name, prompt, skill }) => ({
      ...(isNew(id) ? {} : { id }),
      stage,
      direction,
      kind,
      name,
      ...(kind === "prompt" ? { prompt, skill } : {}),
    })),
});

/** The agent's name for a skill, as kanban's skill_slug makes it. */
export const skillSlug = (name: string) => {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `board-${slug}`.slice(0, 64).replace(/-+$/, "") : "";
};

/** The user's boards and their stages, with calls that change them. */
function useBoards() {
  const [state, setState] = useState<BoardsReply | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useCallback(async <T,>(path: string, method = "GET", json?: unknown): Promise<T> => {
    const res = await contribFetch("kanban", path, { method, json });
    const body = (await res.json().catch(() => ({}))) as T & { detail?: string };
    // kanban passes the router's reason through, e.g. a name already taken.
    if (!res.ok) throw new CallError(body.detail ?? `HTTP ${res.status}`, res.status);
    return body;
  }, []);
  const call = useCallback(
    async (path: string, method = "GET", json?: unknown) => {
      const body = await request<BoardsReply>(path, method, json);
      setState(body);
      return body;
    },
    [request],
  );
  useEffect(() => {
    call("boards").catch((e: unknown) => setError(String((e as Error)?.message ?? e)));
  }, [call]);
  const board = (folder: string) => `boards/${encodeURIComponent(folder)}`;
  const putRow = (folder: string, change: (row: BoardRow) => BoardRow) =>
    setState((s) => s && { ...s, boards: s.boards.map((b) => (b.folder === folder ? change(b) : b)) });
  return {
    boards: state?.boards ?? null,
    error,
    create: async (name: string) => (await call("boards", "POST", { name })).folder ?? "",
    rename: (folder: string, name: string) => call(board(folder), "PATCH", { name }),
    remove: (folder: string) => call(board(folder), "DELETE"),
    reload: () => call("boards"),
    /** Saves a board's stages, tags and skills in one request. */
    save: async (folder: string, draft: Draft) => {
      const reply = await request<{ board: BoardRow }>(board(folder), "PUT", draftBody(draft));
      putRow(folder, () => reply.board);
    },
    /** Records tags a card's tag field made on the board. */
    addTags: (folder: string, tags: Tag[]) => putRow(folder, (row) => ({ ...row, tags: [...row.tags, ...tags] })),
  };
}

type BoardCalls = Pick<ReturnType<typeof useBoards>, "save" | "addTags" | "reload">;

/** Whether a conversation is filed on a board: in its folder or one of its stages. */
const onBoard = (row: BoardRow, conv: ViewConversation) =>
  conv.folderId === row.folder || row.stages.some((s) => s.id === conv.folderId);

export default function BoardsView() {
  const { path, navigate } = useViewRoute();
  const folders = useFolders();
  const conversations = useConversations();
  const { boards, error, create, rename, remove, save, addTags, reload } = useBoards();
  // No ids: the boards themselves changed.
  useContribChanges("kanban", (ids) => {
    if (ids.length === 0) void reload().catch(() => undefined);
  });

  if (error && !boards) return <ErrorState variant="boxed" title="Boards failed to load." error={error} />;
  if (!boards) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Spinner /> Loading boards…
      </div>
    );
  }
  const shown = boards.flatMap((row) => {
    const folder = folders.find((f) => f.id === row.folder);
    return folder ? [{ row, folder }] : [];
  });
  const current = shown.find((b) => b.folder.id === path);
  if (current) {
    return (
      <Board
        key={current.folder.id}
        folder={current.folder}
        stages={current.row.stages}
        tags={current.row.tags ?? []}
        skills={current.row.skills ?? []}
        gates={current.row.gates ?? []}
        boards={shown.map((b) => ({ ...b.folder, first: b.row.stages[0]?.id ?? "" }))}
        conversations={conversations.filter((c) => onBoard(current.row, c))}
        navigate={navigate}
        rename={(name) => rename(current.folder.id, name)}
        remove={() => remove(current.folder.id).then(() => navigate(""))}
        calls={{ save, addTags, reload }}
      />
    );
  }
  if (boards.some((b) => b.folder === path)) {
    // A board just made: its folder reaches the sidebar a moment later.
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Spinner /> Loading board…
      </div>
    );
  }
  return (
    <BoardList
      boards={shown.map(({ row, folder }) => ({ folder, count: conversations.filter((c) => onBoard(row, c)) }))}
      open={navigate}
      create={async (name) => navigate(await create(name))}
    />
  );
}

function BoardList({
  boards,
  open,
  create,
}: {
  boards: Array<{ folder: ViewFolder; count: ViewConversation[] }>;
  open(folder: string): void;
  create(name: string): Promise<void>;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    setError(null);
    await create(n).catch((e: unknown) => setError(`Could not make the board: ${(e as Error).message}`));
    setBusy(false);
  };
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6 phone:p-4" data-testid="kanban-boards">
      <h1 className="text-xl font-semibold">Boards</h1>
      {boards.length === 0 ? (
        <EmptyState title="No boards yet." description="Start one below, then file conversations into its stages." />
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 phone:grid-cols-1 phone:gap-0 phone:divide-y phone:overflow-hidden phone:rounded-md phone:border">
          {boards.map(({ folder: b, count: cards }) => (
            <li key={b.id}>
              <button
                type="button"
                data-testid="kanban-board-link"
                data-folder-id={b.id}
                onClick={() => open(b.id)}
                className="w-full rounded-lg border bg-card p-4 text-start hover:bg-accent/50 phone:rounded-none phone:border-0 phone:px-3 phone:py-2.5"
              >
                <div className="font-medium">{b.name}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {cards.length} conversation{cards.length === 1 ? "" : "s"}
                  {cards.some((c) => c.running) && " · agent working"}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
      <section className="space-y-2">
        <h2 className="text-sm font-medium">New board</h2>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            aria-label="Board name"
            data-testid="kanban-new-board-name"
            className={cn(inputClass, "min-w-0 flex-1")}
            placeholder="Name, e.g. Infra"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
          />
          <Button type="submit" size="sm" disabled={busy || !name.trim()} data-testid="kanban-new-board">
            Create
          </Button>
        </form>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </section>
    </div>
  );
}

function Board({
  folder,
  stages: savedStages,
  tags: savedTags,
  skills: savedSkills,
  gates: savedGates,
  boards,
  conversations,
  navigate,
  rename,
  remove,
  calls,
}: {
  folder: ViewFolder;
  stages: Stage[];
  tags: Tag[];
  skills: Skill[];
  gates: Gate[];
  /** Every board, with the stage a card moved onto it lands in. */
  boards: Array<ViewFolder & { first: string }>;
  conversations: ViewConversation[];
  navigate(path: string): void;
  rename(name: string): Promise<unknown>;
  remove(): Promise<unknown>;
  calls: BoardCalls;
}) {
  const [cards, setCards] = useState<Record<string, CardView>>({});
  // Local moves, shown until the folder update arrives.
  const [pending, setPending] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ column: string; before?: string } | null>(null);
  // A URL naming a conversation opens its chat; main.tsx selects it.
  const [panel, setPanel] = useState(() => threadInUrl() !== null);
  const [chatWidth, setChatWidth] = useChatWidth();
  // Edit board's unsaved stages, tags and skills; null when not editing.
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  // Where to go once the "Save changes?" prompt is answered.
  const [leaving, setLeaving] = useState<string | null>(null);
  // Tags a card's field is making, shown until saved.
  const [making, setMaking] = useState<Tag[]>([]);
  const editing = draft !== null;
  const stages = draft?.stages ?? savedStages;
  const tags = draft?.tags ?? savedTags;
  const dirty =
    draft !== null &&
    JSON.stringify(draftBody(draft)) !== JSON.stringify(draftBody({ stages: savedStages, tags: savedTags, skills: savedSkills, gates: savedGates }));
  const [newStage, setNewStage] = useState("");
  const [newTag, setNewTag] = useState("");
  // The card whose tag field is open.
  const [tagging, setTagging] = useState<string | null>(null);
  const [tab, setTab] = useState<CardTab>("chat");
  const openId = useOpenConversation();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // Recency when first seen, so later activity doesn't reshuffle what shows.
  const rank = useRef(new Map<string, number>());
  for (const c of conversations) if (!rank.current.has(c.id)) rank.current.set(c.id, c.lastActivityAt);
  const [limits, setLimits] = useState<Record<string, number>>({});
  const more = (lane: string) => setLimits((l) => ({ ...l, [lane]: (l[lane] ?? LANE_PAGE) + LANE_PAGE }));

  // One reader drains the queue, at most MAX_READ_CARDS per request.
  const queue = useRef({ ids: new Set<string>(), running: false });
  const load = useCallback(
    (ids: Iterable<string>) => {
      const q = queue.current;
      for (const id of ids) q.ids.add(id);
      if (q.running) return;
      q.running = true;
      void (async () => {
        try {
          while (q.ids.size && live.current) {
            const batch = [...q.ids].slice(0, MAX_READ_CARDS);
            for (const id of batch) q.ids.delete(id);
            const res = await contribFetch("kanban", `boards/${encodeURIComponent(folder.id)}/cards`, {
              method: "POST",
              json: { conversations: batch },
            }).catch(() => null);
            const body = res?.ok ? ((await res.json().catch(() => null)) as { cards?: Record<string, CardView> } | null) : null;
            if (body?.cards && live.current) setCards((p) => ({ ...p, ...body.cards }));
          }
        } finally {
          q.running = false;
        }
      })();
    },
    [folder.id],
  );

  useEffect(() => {
    setPending((p) => {
      const left = Object.fromEntries(
        Object.entries(p).filter(([id, stage]) => conversations.find((c) => c.id === id)?.folderId !== stage),
      );
      return Object.keys(left).length === Object.keys(p).length ? p : left;
    });
  }, [conversations]);

  const first = stages[0]?.id ?? "";
  const last = stages.at(-1)?.id ?? "";
  const stageOf = useCallback(
    (conv: ViewConversation) => {
      const at = pending[conv.id] ?? conv.folderId ?? "";
      return stages.some((s) => s.id === at) ? at : first;
    },
    [pending, stages, first],
  );
  const todos = useMemo(() => {
    const done = new Set(conversations.filter((c) => stageOf(c) === last).map((c) => c.id));
    const gateName = new Map(savedGates.map((g) => [g.id, g.name]));
    return userTodos(conversations, {
      done: (id) => done.has(id),
      awaiting: (id) => (cards[id]?.awaiting ?? []).flatMap((g) => (gateName.has(g) ? [gateName.get(g)!] : [])),
    });
  }, [conversations, cards, savedGates, stageOf, last]);
  const todosOf = useMemo(() => {
    const by = new Map<string, Todo[]>();
    for (const t of todos) by.set(t.id, [...(by.get(t.id) ?? []), t]);
    return by;
  }, [todos]);
  // The For you filter, kept per board; editing shows every card.
  const forYouKey = `kanban.forYou.${folder.id}`;
  const [forYou, setForYou] = useState(() => readFlag(forYouKey));
  useEffect(() => setForYou(readFlag(forYouKey)), [forYouKey]);
  const toggleForYou = () => {
    writeFlag(forYouKey, !forYou);
    setForYou(!forYou);
  };
  const filtering = forYou && !editing;
  const sidebarSearch = useSidebarSearch();
  const search = editing ? null : sidebarSearch;
  // Each lane's cards, the most recent LANE_PAGE (or more once scrolled) shown; under the
  // For you filter or a sidebar search, every matching card and nothing else.
  const { lanes, counts } = useMemo(() => {
    const all: Record<string, ViewConversation[]> = Object.fromEntries(stages.map((s) => [s.id, []]));
    for (const conv of conversations) {
      if ((!filtering || todosOf.has(conv.id)) && (!search || search(conv))) all[stageOf(conv)]?.push(conv);
    }
    const recent = (c: ViewConversation) => rank.current.get(c.id) ?? c.lastActivityAt;
    const pos = (id: string) => cards[id]?.card?.position ?? 0;
    const lanes: Record<string, ViewConversation[]> = {};
    const counts: Record<string, number> = {};
    for (const [id, lane] of Object.entries(all)) {
      counts[id] = lane.length;
      lanes[id] = pageLane(lane, filtering || search ? lane.length : (limits[id] ?? LANE_PAGE), recent, pos);
    }
    return { lanes, counts };
  }, [stages, conversations, cards, stageOf, limits, filtering, search, todosOf]);

  // Read each shown card once, and every card short of the last stage for its to-dos;
  // pushes re-read the cards they name.
  const shown = useMemo(
    () => [...new Set([...Object.values(lanes).flat(), ...conversations.filter((c) => stageOf(c) !== last)].map((c) => c.id))],
    [lanes, conversations, stageOf, last],
  );
  const read = useRef(new Set<string>());
  const shownKey = shown.join(",");
  useEffect(() => {
    const fresh = shownKey ? shownKey.split(",").filter((id) => !read.current.has(id)) : [];
    for (const id of fresh) read.current.add(id);
    if (fresh.length) load(fresh);
  }, [shownKey, load]);
  useContribChanges("kanban", (ids) => load(ids.length ? ids.filter((id) => read.current.has(id)) : shown));

  // A blocker is done once in the last stage, wherever it is now.
  const waitingOn = (id: string) =>
    (cards[id]?.blockers ?? []).filter((b) => {
      const conv = conversations.find((c) => c.id === b.id);
      return conv ? stageOf(conv) !== last : !b.done;
    });

  // Board order, for stepping through cards with the chat open.
  const order = useMemo(() => stages.flatMap((s) => lanes[s.id] ?? []), [stages, lanes]);
  const at = order.findIndex((c) => c.id === openId);
  const showing = panel && (at >= 0 || openId === null);
  const openConv = at >= 0 ? order[at] : undefined;
  // A new conversation has no card yet, so it shows its chat.
  const shownTab = openConv ? tab : "chat";
  // Keep ?thread= naming the shown chat, so a reload reopens it.
  useEffect(() => {
    if (showing && openId) setThreadInUrl(openId);
    else if (!panel) setThreadInUrl(null);
  }, [showing, openId, panel]);
  // A card opens its chat, or its Details when the filter shows it for an approval.
  const openCard = (id: string) => {
    openConversation(id);
    if (filtering && todosOf.get(id)?.some((t) => t.kind === "approval")) setTab("details");
    setPanel(true);
  };
  const step = (by: -1 | 1) => {
    const next = order[at + by];
    if (next) openConversation(next.id);
  };

  // The card a finger is dragging, and the last touch drop that can still be undone.
  const [lifted, setLifted] = useState<string | null>(null);
  const liftedConv = lifted ? conversations.find((c) => c.id === lifted) : undefined;
  const touchMoved = useRef<string | null>(null);
  const [moved, setMoved] = useState<{ id: string; from: string; to: string } | null>(null);
  useEffect(() => {
    if (!moved) return;
    // Page the strip to the card's new stage.
    document
      .querySelector(`[data-testid="kanban-lane"][data-column="${CSS.escape(moved.to)}"]`)
      ?.scrollIntoView({ inline: "start", block: "nearest", behavior: "smooth" });
    const t = window.setTimeout(() => setMoved(null), 6000);
    return () => window.clearTimeout(t);
  }, [moved]);

  const move = useCallback(
    async (id: string, column: string, before?: string) => {
      const conv = conversations.find((c) => c.id === id);
      const from = conv ? stageOf(conv) : first;
      const lane = (lanes[column] ?? []).filter((c) => c.id !== id);
      const idx = before ? Math.max(0, lane.findIndex((c) => c.id === before)) : lane.length;
      const pos = (c: ViewConversation) => cards[c.id]?.card?.position ?? 0;
      // Tied positions can't hold a drop between them, so renumber the lane in its shown order.
      const tied = lane.some((c, i) => i > 0 && pos(c) <= pos(lane[i - 1]));
      const position = tied ? idx : between(lane[idx - 1] && pos(lane[idx - 1]), lane[idx] && pos(lane[idx]));
      const shifts: Array<[string, number]> = tied
        ? [...lane.slice(0, idx), undefined, ...lane.slice(idx)].flatMap((c, i) => (c && pos(c) !== i ? [[c.id, i]] : []))
        : [];
      // As the server does: a move is the user's update, a reorder keeps who updated last.
      const now = new Date().toISOString();
      const placed = (cid: string, at: number, moved: boolean): CardView => {
        const old = cards[cid]?.card;
        const by = moved || !old ? { updated_by: "user", updated_at: now } : {};
        return { ...cards[cid], card: { note: "", ...old, ...by, column, position: at } as CardRow };
      };
      const prev = { cards, pending };
      setCards((p) => ({
        ...p,
        ...Object.fromEntries(shifts.map(([cid, at]) => [cid, placed(cid, at, false)])),
        [id]: placed(id, position, from !== column),
      }));
      if (from !== column) {
        // Shown in its new lane, however old it is.
        rank.current.set(id, Date.now());
        setPending((p) => ({ ...p, [id]: column }));
      }
      const put = (cid: string, at: number) =>
        conversationApi("kanban", cid, "card", { method: "PUT", json: { column, position: at } })
          .then((r) => r.ok)
          .catch(() => false);
      // File the conversation in the stage's folder first.
      const filed = from === column || (await moveToFolder(id, column).catch(() => false));
      const ok = filed && (await Promise.all([put(id, position), ...shifts.map(([cid, at]) => put(cid, at))])).every(Boolean);
      if (!live.current) return;
      if (!ok) {
        setCards(prev.cards);
        setPending(prev.pending);
        setError("Could not move the card. Try again.");
        return;
      }
      setError(null);
      const touched = touchMoved.current === id;
      if (touched) touchMoved.current = null;
      if (from !== column) {
        if (touched) setMoved({ id, from, to: column });
        const label = (sid: string) => stages.find((s) => s.id === sid)?.label ?? sid;
        void send(id, `I moved this card from **${label(from)}** to **${label(column)}** on the "${folder.name}" board.`);
      }
    },
    [cards, pending, lanes, stages, first, folder.name, conversations, stageOf],
  );

  // Filed in the other board's first stage, then recorded there, so the old board's tags
  // and blockers are dropped; it leaves this board's lanes once the folder update arrives.
  const moveToBoard = useCallback(
    async (id: string, board: string) => {
      const to = boards.find((b) => b.id === board);
      if (!to?.first) return;
      const ok =
        (await moveToFolder(id, to.first).catch(() => false)) &&
        (await conversationApi("kanban", id, "card", { method: "PUT", json: { column: to.first } })
          .then((r) => r.ok)
          .catch(() => false));
      if (!live.current) return;
      if (!ok) return setError("Could not move the card to that board. Try again.");
      setError(null);
      void send(id, `I moved this card from the "${folder.name}" board to the "${to.name}" board.`);
    },
    [boards, folder.name],
  );

  // The user's move is never gated, but a move past prompt gates (e.g. the tests) asks
  // first whether the card's agent should make it instead, so it carries them out.
  const [checking, setChecking] = useState<CheckAsk | null>(null);
  const requestMove = useCallback(
    (id: string, column: string, before?: string) => {
      const conv = conversations.find((c) => c.id === id);
      const from = conv ? stageOf(conv) : first;
      const owed = gatesOnTheWay(savedStages, savedGates, from, column);
      const prompts = owed.filter((g) => g.kind === "prompt");
      if (prompts.length === 0) return void move(id, column, before);
      setChecking({
        id,
        column,
        before,
        title: conv?.title || "This card",
        stage: stages.find((s) => s.id === column)?.label ?? column,
        prompts,
        approvals: owed.filter((g) => g.kind === "approval"),
        skills: savedSkills,
      });
    },
    [conversations, stageOf, first, savedStages, savedGates, savedSkills, stages, move],
  );

  const tagsOf = useCallback(
    (id: string) => {
      const on = new Set(cards[id]?.tags ?? []);
      return [...tags, ...making].filter((t) => on.has(t.id));
    },
    [cards, tags, making],
  );

  /** Saves a card's tags once its field closes, making the tags named in `create`. */
  const setTags = useCallback(
    async (id: string, ids: string[], create: string[]) => {
      const prev = cards[id];
      const pending: Tag[] = [];
      for (const name of create) {
        const color = pickColor([...tags, ...pending].map((t) => t.color));
        pending.push({ id: `${NEW}${name}`, name, color, position: 0 });
      }
      setMaking((m) => [...m, ...pending]);
      setCards((p) => ({ ...p, [id]: { ...p[id], card: p[id]?.card ?? null, tags: [...ids, ...pending.map((t) => t.id)] } }));
      const reply = await conversationApi("kanban", id, "card/tags", {
        method: "PUT",
        json: { tags: ids, board: folder.id, create },
      })
        .then((r) => (r.ok ? (r.json() as Promise<{ tags: string[]; created: Tag[] }>) : null))
        .catch(() => null);
      if (!live.current) return;
      setMaking((m) => m.filter((t) => !pending.includes(t)));
      if (!reply) {
        setCards((p) => ({ ...p, [id]: prev ?? { card: null } }));
        setError("Could not change the card's tags. Try again.");
        return;
      }
      if (reply.created.length) calls.addTags(folder.id, reply.created);
      setCards((p) => ({ ...p, [id]: { ...p[id], card: p[id]?.card ?? null, tags: reply.tags } }));
      setError(null);
    },
    [cards, calls, folder.id, tags],
  );

  const edit = (change: (d: Draft) => Draft) => setDraft((d) => d && change(d));
  const shift = <T,>(list: T[], i: number, by: -1 | 1) => {
    const out = [...list];
    [out[i], out[i + by]] = [out[i + by], out[i]];
    return out;
  };
  const shiftTag = (i: number, by: -1 | 1) => edit((d) => ({ ...d, tags: shift(d.tags, i, by) }));
  const shiftStage = (i: number, by: -1 | 1) => edit((d) => ({ ...d, stages: shift(d.stages, i, by) }));
  const changeSkill = (id: string, patch: Partial<Skill>) =>
    edit((d) => ({ ...d, skills: d.skills.map((k) => (k.id === id ? { ...k, ...patch } : k)) }));
  const changeGate = (id: string, patch: Partial<Gate>) =>
    edit((d) => ({ ...d, gates: d.gates.map((g) => (g.id === id ? { ...g, ...patch } : g)) }));
  // A gate sits on a saved stage; a new stage gets its gates once the board is saved.
  const gateStages = draft?.stages.filter((s) => !isNew(s.id)) ?? [];
  const gateSkills = draft?.skills.filter((k) => !isNew(k.id)) ?? [];
  const addGate = (stage: string) =>
    edit((d) => ({
      ...d,
      gates: [
        ...d.gates,
        {
          id: newId(), stage, direction: "leave", kind: "approval", name: GATE_NAMES.approval, position: 0,
          prompt: "", skill: "",
        },
      ],
    }));
  const changeTag = (id: string, patch: Partial<Tag>) =>
    edit((d) => ({ ...d, tags: d.tags.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));

  /** Sends the draft in one request; whether the board now matches it. */
  const saveDraft = async () => {
    if (!draft) return true;
    if (!dirty) {
      setDraft(null);
      return true;
    }
    setSaving(true);
    try {
      await calls.save(folder.id, draft);
      if (!live.current) return true;
      setDraft(null);
      setError(null);
      return true;
    } catch (e) {
      if (!live.current) return false;
      setError(`Could not save the board: ${(e as Error).message}`);
      if (e instanceof CallError && e.status >= 500) {
        // Part may have saved; restart from the stored board.
        await calls.reload().catch(() => undefined);
        if (live.current) setDraft(null);
      }
      return false;
    } finally {
      if (live.current) setSaving(false);
    }
  };

  /** Opens Edit board, or saves and closes it. */
  const toggleEditing = () => {
    if (editing) return void saveDraft();
    setTagging(null);
    setDraft({ stages: savedStages, tags: savedTags, skills: savedSkills, gates: savedGates });
  };

  const renameBoard = () => {
    const name = window.prompt("Rename the board", folder.name)?.trim();
    if (name && name !== folder.name) {
      rename(name).catch((e: unknown) => setError(`Could not rename the board: ${(e as Error).message}`));
    }
  };

  const deleteBoard = () => {
    const ok = window.confirm(`Delete the "${folder.name}" board and its stages? Its conversations stay, unfiled.`);
    if (ok) remove().catch((e: unknown) => setError(`Could not delete the board: ${(e as Error).message}`));
  };

  /** Goes to `path`, asking first when the board has unsaved edits. */
  const leave = (path: string) => (dirty ? setLeaving(path) : navigate(path));

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="kanban-board" data-folder-id={folder.id}>
      {liftedConv && (
        <StageDropOverlay
          title={liftedConv.title || "this card"}
          stages={stages
            .filter((s) => !isNew(s.id))
            .map((s) => ({
              id: s.id,
              label: s.label,
              count: (lanes[s.id] ?? []).length,
              here: s.id === stageOf(liftedConv),
              gates: gatesOnTheWay(savedStages, savedGates, stageOf(liftedConv), s.id).map((g) => g.name),
            }))}
        />
      )}
      {moved && (
        <div
          role="status"
          data-testid="kanban-moved-toast"
          className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-1/2 z-[70] flex -translate-x-1/2 items-center gap-3 rounded-lg bg-foreground px-3.5 py-2 text-sm whitespace-nowrap text-background shadow-lg"
        >
          Moved to {stages.find((s) => s.id === moved.to)?.label ?? moved.to}
          <button
            type="button"
            data-testid="kanban-moved-undo"
            className="font-semibold underline underline-offset-2"
            onClick={() => {
              setMoved(null);
              void move(moved.id, moved.from);
            }}
          >
            Undo
          </button>
        </div>
      )}
      <div className={cn("flex items-center gap-1 border-b px-2 py-1.5 md:gap-2 md:px-4 md:py-2", showing && "max-md:hidden")}>
        <Button size="sm" variant="ghost" data-testid="kanban-all-boards" aria-label="Boards" onClick={() => leave("")}>
          <ArrowLeft aria-hidden /> <span className="max-md:hidden">Boards</span>
        </Button>
        <select
          aria-label="Board"
          data-testid="kanban-switch-board"
          value={folder.id}
          onChange={(e) => leave(e.currentTarget.value)}
          className={cn(inputClass, "min-w-0 flex-1 py-1 font-semibold md:flex-none")}
        >
          {boards.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <div className="ms-auto flex items-center gap-1 md:gap-2">
          {!editing && (
            <Button
              size="sm"
              variant={forYou ? "secondary" : "ghost"}
              data-testid="kanban-for-you"
              aria-pressed={forYou}
              aria-label="For you"
              title="Show only the cards waiting on you: approvals, questions and open PRs"
              onClick={toggleForYou}
            >
              <Inbox aria-hidden />
              <span className="max-md:hidden">For you</span>
              {todosOf.size > 0 && (
                <span data-testid="kanban-for-you-count" className="rounded-full bg-primary/10 px-1.5 text-xs tabular-nums">
                  {todosOf.size}
                </span>
              )}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            data-testid="kanban-new"
            aria-label="New conversation"
            onClick={() => {
              // A stage made in the draft has no folder yet.
              newConversation({ folderId: first && !isNew(first) ? first : folder.id });
              setPanel(true);
            }}
          >
            <Plus aria-hidden className="md:hidden" />
            <span className="max-md:hidden">New conversation</span>
          </Button>
          {dirty && (
            <>
              <span data-testid="kanban-unsaved" className="text-xs text-muted-foreground max-md:hidden">
                Unsaved changes
              </span>
              <Button size="sm" variant="ghost" data-testid="kanban-discard" disabled={saving} onClick={() => setDraft(null)}>
                Discard
              </Button>
            </>
          )}
          <Button
            size="sm"
            variant={dirty ? "default" : editing ? "secondary" : "ghost"}
            data-testid="kanban-edit-stages"
            aria-pressed={editing}
            disabled={saving}
            // Phones open Edit board from the menu.
            className={cn(!editing && "max-md:hidden")}
            onClick={toggleEditing}
          >
            {saving && <Spinner />}
            {dirty ? (
              "Save"
            ) : editing ? (
              <>
                Done<span className="max-md:hidden"> editing</span>
              </>
            ) : (
              "Edit board"
            )}
          </Button>
          <Button size="sm" variant="ghost" data-testid="kanban-rename-board" className="max-md:hidden" onClick={renameBoard}>
            Rename
          </Button>
          <Button size="sm" variant="ghost" data-testid="kanban-delete-board" className="max-md:hidden" onClick={deleteBoard}>
            Delete board
          </Button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button size="sm" variant="ghost" data-testid="kanban-board-menu" aria-label="Board actions" className="md:hidden">
                <MoreHorizontal aria-hidden />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content align="end" sideOffset={4} className="z-50 min-w-36 rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md">
                {!editing && (
                  <DropdownMenu.Item onSelect={toggleEditing} className="cursor-pointer rounded px-2 py-1 outline-none data-[highlighted]:bg-accent">
                    Edit board
                  </DropdownMenu.Item>
                )}
                {/* Deferred so the menu closes before the browser dialog opens. */}
                <DropdownMenu.Item onSelect={() => setTimeout(renameBoard)} className="cursor-pointer rounded px-2 py-1 outline-none data-[highlighted]:bg-accent">
                  Rename
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => setTimeout(deleteBoard)} className="cursor-pointer rounded px-2 py-1 outline-none data-[highlighted]:bg-accent text-destructive">
                  Delete board
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </div>
      {filtering && todos.length === 0 && (
        <p data-testid="kanban-for-you-empty" className="px-4 pt-2 text-xs text-muted-foreground">
          Nothing on this board is waiting on you.
        </p>
      )}
      {search && !(filtering && todos.length === 0) && Object.values(counts).every((n) => n === 0) && (
        <p data-testid="kanban-search-empty" className="px-4 pt-2 text-xs text-muted-foreground">
          No cards match the sidebar search.
        </p>
      )}
      {error && (
        <p role="alert" className="px-4 pt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {editing && (
        <section data-testid="kanban-tags" aria-label="Tags" className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
          <h2 className="text-xs font-medium text-muted-foreground">Tags</h2>
          {tags.length === 0 && <span className="text-xs text-muted-foreground">None yet. You and the agent can put these on cards.</span>}
          {tags.map((t, i) => (
            <span key={t.id} data-testid="kanban-tag-tools" className="flex items-center gap-0.5 rounded border ps-1">
              <TagChip tag={t} />
              <select
                aria-label={`Color of ${t.name}`}
                value={t.color}
                onChange={(e) => changeTag(t.id, { color: e.currentTarget.value })}
                className="bg-transparent text-[11px]"
              >
                {TAG_COLORS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <Button size="icon-xs" variant="ghost" aria-label={`Move ${t.name} left`} disabled={i === 0} onClick={() => shiftTag(i, -1)}>
                <ChevronLeft aria-hidden />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Move ${t.name} right`}
                disabled={i === tags.length - 1}
                onClick={() => shiftTag(i, 1)}
              >
                <ChevronRight aria-hidden />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Rename ${t.name}`}
                onClick={() => {
                  const name = window.prompt("Rename the tag", t.name)?.trim();
                  if (name && name !== t.name) changeTag(t.id, { name });
                }}
              >
                <Pencil aria-hidden />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Delete ${t.name}`}
                onClick={() => {
                  const uses = conversations.filter((c) => cards[c.id]?.tags?.includes(t.id)).length;
                  const ask = uses ? `Remove "${t.name}" from ${uses} card${uses === 1 ? "" : "s"} and delete it?` : `Delete the "${t.name}" tag?`;
                  if (window.confirm(ask)) edit((d) => ({ ...d, tags: d.tags.filter((x) => x.id !== t.id) }));
                }}
              >
                <Trash2 aria-hidden />
              </Button>
            </span>
          ))}
          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const name = newTag.trim();
              if (!name) return;
              if (tags.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
                setError(`This board already has a tag named "${name}".`);
                return;
              }
              const color = pickColor(tags.map((t) => t.color));
              edit((d) => ({ ...d, tags: [...d.tags, { id: newId(), name, color, position: 0 }] }));
              setNewTag("");
              setError(null);
            }}
          >
            <input
              aria-label="New tag name"
              data-testid="kanban-new-tag-name"
              className={cn(inputClass, "w-36 py-1 text-xs")}
              placeholder="New tag, e.g. bug"
              maxLength={24}
              value={newTag}
              onChange={(e) => setNewTag(e.currentTarget.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={!newTag.trim()}>
              <Plus aria-hidden /> Add tag
            </Button>
          </form>
        </section>
      )}
      {editing && draft && (
        <section data-testid="kanban-skills" aria-label="Skills" className="space-y-2 border-b px-4 py-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 className="text-xs font-medium text-muted-foreground">Skills</h2>
            <span className="text-xs text-muted-foreground">
              Context every agent on this board gets as a skill: conventions, where things live, how to ship.
            </span>
          </div>
          {draft.skills.map((k) => (
            <div key={k.id} data-testid="kanban-skill" className="space-y-1 rounded border p-2">
              <div className="flex items-center gap-2">
                <input
                  aria-label="Skill name"
                  data-testid="kanban-skill-name"
                  className={cn(inputClass, "min-w-0 flex-1 py-1 text-xs")}
                  placeholder="Name, e.g. Release steps"
                  maxLength={MAX_SKILL_NAME_CHARS}
                  value={k.name}
                  onChange={(e) => changeSkill(k.id, { name: e.currentTarget.value })}
                />
                {skillSlug(k.name) && (
                  <code className="shrink-0 text-[11px] text-muted-foreground" title="The agent's name for it">
                    {skillSlug(k.name)}
                  </code>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Delete ${k.name || "this skill"}`}
                  onClick={() => edit((d) => ({ ...d, skills: d.skills.filter((x) => x.id !== k.id) }))}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
              <textarea
                aria-label={`Text of ${k.name || "the skill"}`}
                data-testid="kanban-skill-body"
                className={cn(inputClass, "min-h-20 w-full py-1 font-mono text-xs")}
                placeholder="Markdown the agent reads, e.g. Open PRs against develop, never main."
                maxLength={MAX_SKILL_CHARS}
                value={k.body}
                onChange={(e) => changeSkill(k.id, { body: e.currentTarget.value })}
              />
            </div>
          ))}
          <Button
            size="sm"
            variant="outline"
            data-testid="kanban-add-skill"
            disabled={draft.skills.length >= MAX_BOARD_SKILLS}
            onClick={() => edit((d) => ({ ...d, skills: [...d.skills, { id: newId(), name: "", body: "", position: 0 }] }))}
          >
            <Plus aria-hidden /> Add skill
          </Button>
        </section>
      )}
      {editing && draft && (
        <section data-testid="kanban-gates" aria-label="Gates" className="space-y-2 border-b px-4 py-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 className="text-xs font-medium text-muted-foreground">Gates</h2>
            <span className="text-xs text-muted-foreground">
              What a card must pass as its agent moves it out of a stage, or into one. A prompt asks the agent to do
              something and say how it went; an approval asks you. Your own moves skip them.
            </span>
          </div>
          {draft.gates.map((g) => (
            <div key={g.id} data-testid="kanban-gate-edit" data-gate-kind={g.kind} className="space-y-1 rounded bg-muted/40 p-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={`Direction of ${g.name || "the gate"}`}
                  data-testid="kanban-gate-direction"
                  className={cn(inputClass, "w-auto shrink-0 py-1 text-xs")}
                  value={g.direction}
                  onChange={(e) => changeGate(g.id, { direction: e.currentTarget.value as Gate["direction"] })}
                >
                  <option value="leave">Leaving</option>
                  <option value="enter">Entering</option>
                </select>
                <select
                  aria-label={`Stage of ${g.name || "the gate"}`}
                  data-testid="kanban-gate-stage"
                  className={cn(inputClass, "w-auto shrink-0 py-1 text-xs")}
                  value={g.stage}
                  onChange={(e) => changeGate(g.id, { stage: e.currentTarget.value })}
                >
                  {gateStages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={`Kind of ${g.name || "the gate"}`}
                  data-testid="kanban-gate-kind"
                  className={cn(inputClass, "w-auto shrink-0 py-1 text-xs")}
                  value={g.kind === "prompt" && g.skill ? `skill:${g.skill}` : g.kind}
                  onChange={(e) => {
                    const picked = e.currentTarget.value;
                    const kind: Gate["kind"] = picked === "approval" ? "approval" : "prompt";
                    const skill = picked.startsWith("skill:") ? picked.slice("skill:".length) : "";
                    // A name the user hasn't touched follows the kind.
                    changeGate(g.id, { kind, skill, name: g.name === GATE_NAMES[g.kind] ? GATE_NAMES[kind] : g.name });
                  }}
                >
                  <option value="approval">asks your approval</option>
                  <option value="prompt">asks the agent</option>
                  {gateSkills.map((k) => (
                    <option key={k.id} value={`skill:${k.id}`}>
                      asks the agent to follow {k.name}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Gate name"
                  data-testid="kanban-gate-name"
                  className={cn(inputClass, "min-w-0 flex-1 py-1 text-xs")}
                  placeholder={g.kind === "approval" ? "Name, e.g. Design approved" : "Name, e.g. Unit tests"}
                  maxLength={MAX_GATE_NAME_CHARS}
                  value={g.name}
                  onChange={(e) => changeGate(g.id, { name: e.currentTarget.value })}
                />
                {setByAgent(g) && (
                  <span
                    data-testid="kanban-gate-by-agent"
                    className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                    title="An agent on this board added this gate. Editing it makes it yours."
                  >
                    set by an agent
                  </span>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Delete ${g.name || "this gate"}`}
                  onClick={() => edit((d) => ({ ...d, gates: d.gates.filter((x) => x.id !== g.id) }))}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
              {g.kind === "prompt" && (
                <textarea
                  aria-label={`Prompt for ${g.name || "the gate"}`}
                  data-testid="kanban-gate-prompt"
                  className={cn(inputClass, "min-h-12 w-full py-1 text-xs")}
                  placeholder={
                    g.skill
                      ? "Anything more, e.g. what counts as passing"
                      : "What the agent must do, and what counts as passing, e.g. Run the tests in /workspace/scooter on a clean checkout of your last commit; pass if they all do."
                  }
                  maxLength={MAX_GATE_PROMPT_CHARS}
                  value={g.prompt}
                  onChange={(e) => changeGate(g.id, { prompt: e.currentTarget.value })}
                />
              )}
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="ghost"
              data-testid="kanban-add-gate"
              disabled={!gateStages.length || draft.gates.length >= MAX_BOARD_GATES}
              onClick={() => addGate(gateStages[0].id)}
            >
              <Plus aria-hidden /> Add gate
            </Button>
            {draft.stages.some((s) => isNew(s.id)) && (
              <span className="text-[11px] text-muted-foreground">Save the board to put gates on a new stage.</span>
            )}
          </div>
        </section>
      )}
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-4 max-md:snap-x max-md:snap-mandatory max-md:scroll-px-4",
            // Snapping would undo each auto-scroll step of a touch drag; it pages again on release.
            "has-[[data-touch-dragging]]:snap-none",
            // Phones show the open card instead of the lanes.
            showing && "max-md:hidden",
          )}
        >
          {stages.map((col, i) => (
            <section
              key={col.id}
              data-testid="kanban-lane"
              data-column={col.id}
              aria-label={col.label}
              data-drop-target={isNew(col.id) ? undefined : "stage"}
              onDragOver={(e) => {
                // A draft stage has no folder to file into yet.
                if (!dragging || isNew(col.id)) return;
                e.preventDefault();
                if (dropAt?.column !== col.id || dropAt.before) setDropAt({ column: col.id });
              }}
              onDrop={(e) => {
                const id = e.dataTransfer.getData(CARD_MIME) || dragging;
                e.preventDefault();
                setDragging(null);
                setDropAt(null);
                if (id) requestMove(id, col.id, dropAt?.column === col.id ? dropAt.before : undefined);
              }}
              className={cn(
                "flex w-64 shrink-0 flex-col rounded-md border bg-muted/40 max-md:w-[85vw] max-md:snap-start",
                "data-[drop-hover=true]:ring-2 data-[drop-hover=true]:ring-primary/50",
                dropAt?.column === col.id && !dropAt.before && "ring-2 ring-primary/50",
              )}
            >
              <header className="flex items-center justify-between gap-1 px-3 py-2 text-sm font-medium phone:rounded-t-md phone:border-b phone:bg-muted/60 phone:font-semibold">
                <span className="truncate">{col.label}</span>
                {editing ? (
                  <span className="flex shrink-0 items-center" data-testid="kanban-stage-tools">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Move ${col.label} left`}
                      disabled={i === 0}
                      onClick={() => shiftStage(i, -1)}
                    >
                      <ChevronLeft aria-hidden />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Move ${col.label} right`}
                      disabled={i === stages.length - 1}
                      onClick={() => shiftStage(i, 1)}
                    >
                      <ChevronRight aria-hidden />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Rename ${col.label}`}
                      data-testid="kanban-rename-stage"
                      onClick={() => {
                        const name = window.prompt("Rename the stage", col.label)?.trim();
                        if (name && name !== col.label) {
                          edit((d) => ({ ...d, stages: d.stages.map((s) => (s.id === col.id ? { ...s, label: name } : s)) }));
                        }
                      }}
                    >
                      <Pencil aria-hidden />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete ${col.label}`}
                      data-testid="kanban-delete-stage"
                      disabled={stages.length <= 1}
                      onClick={() => {
                        const to = (i === 0 ? stages[1] : stages[0])?.label;
                        if (window.confirm(`Delete the "${col.label}" stage? Its cards move to "${to}".`)) {
                          edit((d) => ({ ...d, stages: d.stages.filter((s) => s.id !== col.id) }));
                        }
                      }}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </span>
                ) : (
                  <span className="text-xs tabular-nums text-muted-foreground">{counts[col.id] ?? 0}</span>
                )}
              </header>
              <ol
                className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pt-1 pb-2"
                onScroll={(e) => {
                  const el = e.currentTarget;
                  const hidden = (counts[col.id] ?? 0) > (lanes[col.id]?.length ?? 0);
                  if (hidden && el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_SLACK_PX) more(col.id);
                }}
              >
                {i === 0 && !editing && (
                  <li
                    onDragOver={(e) => {
                      // A drop on the tile goes to the top of the lane.
                      const top = lanes[col.id]?.[0]?.id;
                      if (!dragging || !top || top === dragging) return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (dropAt?.before !== top) setDropAt({ column: col.id, before: top });
                    }}
                  >
                    <button
                      type="button"
                      data-testid="kanban-stage-new"
                      aria-label={`New conversation in ${col.label}`}
                      onClick={() => {
                        newConversation({ folderId: col.id });
                        setPanel(true);
                      }}
                      className="flex w-full items-center gap-1.5 rounded-md border border-dashed px-2 py-1.5 text-xs text-muted-foreground hover:border-foreground/30 hover:bg-background hover:text-foreground"
                    >
                      <Plus aria-hidden className="size-3.5" /> New conversation
                    </button>
                  </li>
                )}
                {(lanes[col.id] ?? []).map((conv) => {
                  const card = cards[conv.id]?.card;
                  const waiting = waitingOn(conv.id);
                  const cardTags = tagsOf(conv.id);
                  const open = showing && conv.id === openId;
                  return (
                    <CardItem
                      key={conv.id}
                      cardId={conv.id}
                      touchEnabled={tagging !== conv.id && !editing}
                      onTouchLift={(up) => setLifted(up ? conv.id : null)}
                      onTouchDrop={(column) => {
                        touchMoved.current = conv.id;
                        requestMove(conv.id, column);
                      }}
                      data-testid="kanban-card"
                      data-conversation-id={conv.id}
                      data-open={open || undefined}
                      data-blocked={waiting.length > 0 || undefined}
                      draggable={tagging !== conv.id}
                      // Card opens its chat; inner controls keep their clicks.
                      onClick={(e) => {
                        if (tagging === conv.id || (e.target as HTMLElement).closest("button, input, a, [role=listbox]")) return;
                        openCard(conv.id);
                      }}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(CARD_MIME, conv.id);
                        e.dataTransfer.effectAllowed = "move";
                        setDragging(conv.id);
                      }}
                      onDragEnd={() => {
                        setDragging(null);
                        setDropAt(null);
                      }}
                      onDragOver={(e) => {
                        if (!dragging || dragging === conv.id) return;
                        e.preventDefault();
                        e.stopPropagation();
                        if (dropAt?.before !== conv.id) setDropAt({ column: col.id, before: conv.id });
                      }}
                      className={cn(
                        "group cursor-pointer rounded-md border bg-background p-2 text-sm shadow-xs",
                        open && "ring-2 ring-primary",
                        waiting.length > 0 && "border-dashed bg-muted/40",
                        dragging === conv.id && "opacity-50",
                        "data-[touch-dragging=true]:opacity-50 [-webkit-touch-callout:none] [@media(hover:none)]:select-none",
                        dropAt?.before === conv.id && "border-t-2 border-t-primary",
                      )}
                    >
                      <div className="flex items-start gap-1">
                        <button
                          type="button"
                          onClick={() => openCard(conv.id)}
                          className="flex min-w-0 flex-1 items-start gap-2 text-start"
                          title={conv.title}
                        >
                          {conv.dot && <StatusDot dot={conv.dot} />}
                          <span className="line-clamp-2 font-medium">{conv.title}</span>
                          <PriorityMark priority={cards[conv.id]?.priority} />
                          {(cards[conv.id]?.awaiting ?? []).length > 0 && (
                            <span
                              data-testid="kanban-card-awaiting"
                              title={`Waiting for your approval: ${savedGates
                                .filter((g) => cards[conv.id]?.awaiting?.includes(g.id))
                                .map((g) => g.name)
                                .join(", ")}`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-500/15 px-1 text-[10px] font-semibold uppercase leading-4 text-amber-700 dark:text-amber-300"
                            >
                              <ShieldCheck aria-hidden className="size-3" /> Approve
                            </span>
                          )}
                          {filtering && conv.dot === "question" && (
                            <span
                              data-testid="kanban-card-question"
                              title="Waiting on your answer"
                              className="inline-flex shrink-0 items-center gap-0.5 rounded bg-red-500/15 px-1 text-[10px] font-semibold uppercase leading-4 text-red-700 dark:text-red-300"
                            >
                              <MessageCircleQuestion aria-hidden className="size-3" /> Answer
                            </span>
                          )}
                        </button>
                        {!editing && (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label="Edit tags"
                            aria-expanded={tagging === conv.id}
                            data-testid="kanban-edit-card-tags"
                            // Keep focus in the open field, so this click closes it.
                            onMouseDown={(e) => e.preventDefault()}
                            className={cn(
                              "shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
                              tagging === conv.id && "opacity-100",
                            )}
                            onClick={() => setTagging((t) => (t === conv.id ? null : conv.id))}
                          >
                            <TagIcon aria-hidden />
                          </Button>
                        )}
                      </div>
                      {tagging !== conv.id && cardTags.length > 0 && (
                        <ul data-testid="kanban-card-tags" className="mt-1 flex flex-wrap gap-1" aria-label="Tags">
                          {cardTags.map((t) => (
                            <li key={t.id} className="max-w-full">
                              <TagChip tag={t} />
                            </li>
                          ))}
                        </ul>
                      )}
                      {tagging === conv.id && (
                        <TagInput
                          tags={tags}
                          chosen={cardTags}
                          commit={(ids, create) => void setTags(conv.id, ids, create)}
                          close={() => setTagging(null)}
                        />
                      )}
                      {filtering && <ReviewLinks todos={todosOf.get(conv.id) ?? []} />}
                      {card?.note && (
                        <p data-testid="kanban-card-note" className="mt-1 line-clamp-3 text-xs text-muted-foreground">
                          {card.note}
                        </p>
                      )}
                      <div className="mt-1.5 flex items-center gap-2 text-[11px] text-muted-foreground">
                        <span>{updatedLine(card)}</span>
                        {waiting.length > 0 && (
                          <span
                            data-testid="kanban-blocked-by"
                            className="ms-auto inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400"
                          >
                            <Lock aria-hidden className="size-3" />
                            Blocked by {waiting.length}
                          </span>
                        )}
                      </div>
                    </CardItem>
                  );
                })}
                {(counts[col.id] ?? 0) > (lanes[col.id]?.length ?? 0) && (
                  <li>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid="kanban-lane-more"
                      className="w-full text-xs text-muted-foreground"
                      onClick={() => more(col.id)}
                    >
                      Show {Math.min(LANE_PAGE, (counts[col.id] ?? 0) - (lanes[col.id]?.length ?? 0))} more
                    </Button>
                  </li>
                )}
              </ol>
            </section>
          ))}
          {editing && (
            <form
              data-testid="kanban-add-stage"
              className="flex w-64 shrink-0 flex-col gap-2 self-start rounded-lg border border-dashed p-3 max-md:w-[85vw] max-md:snap-start"
              onSubmit={(e) => {
                e.preventDefault();
                const name = newStage.trim();
                if (!name) return;
                edit((d) => ({ ...d, stages: [...d.stages, { id: newId(), label: name, position: 0 }] }));
                setNewStage("");
              }}
            >
              <input
                aria-label="New stage name"
                data-testid="kanban-new-stage-name"
                className={cn(inputClass, "min-w-0")}
                placeholder="New stage, e.g. Backlog"
                value={newStage}
                onChange={(e) => setNewStage(e.currentTarget.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={!newStage.trim()}>
                <Plus aria-hidden /> Add stage
              </Button>
            </form>
          )}
        </div>
        {showing && (
          <aside
            data-testid="kanban-chat"
            className={cn(
              "relative flex w-full shrink-0 flex-col md:max-w-[calc(100%-280px)] md:border-s",
              chatWidth === null ? "md:w-[min(42rem,50%)]" : "md:w-(--kanban-chat-w)",
            )}
            style={chatWidth === null ? undefined : ({ "--kanban-chat-w": `${chatWidth}px` } as CSSProperties)}
          >
            <ResizeHandle width={chatWidth} resize={setChatWidth} />
            <ConversationRuntime>
            {/* Below md the card is a page of its own, with the board behind it. */}
            <div className="flex items-center border-b px-1 py-1 md:hidden">
              <Button
                size="sm"
                variant="ghost"
                data-testid="kanban-back-to-board"
                aria-label={`Back to ${folder.name}`}
                onClick={() => setPanel(false)}
                className="min-h-10 min-w-0 gap-1 text-brand"
              >
                <ChevronLeft aria-hidden />
                <span className="truncate">{folder.name}</span>
              </Button>
            </div>
            <div className="flex items-center gap-1 border-b px-2 text-sm">
              <CardTabs shown={shownTab} open={!!openConv} select={setTab} />
              <span className="ms-auto" />
              <Button
                size="icon-sm"
                variant="ghost"
                data-testid="kanban-prev"
                aria-label="Previous card"
                title="Previous card"
                disabled={at <= 0}
                onClick={() => step(-1)}
              >
                <ChevronLeft aria-hidden />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                data-testid="kanban-next"
                aria-label="Next card"
                title="Next card"
                disabled={at < 0 || at >= order.length - 1}
                onClick={() => step(1)}
              >
                <ChevronRight aria-hidden />
              </Button>
              {openId && (
                <Button size="sm" variant="ghost" data-testid="kanban-open-in-chat" onClick={() => openInChat(openId)}>
                  Open in chat
                </Button>
              )}
              <Button
                size="icon-sm"
                variant="ghost"
                data-testid="kanban-close-chat"
                className="max-md:hidden"
                aria-label="Close"
                title="Close"
                onClick={() => setPanel(false)}
              >
                <X aria-hidden />
              </Button>
            </div>
            {/* Hidden, not unmounted, so the draft and scroll survive a switch. */}
            <div role="tabpanel" className={cn("min-h-0 flex-1", shownTab !== "chat" && "hidden")}>
              <ChatPanel />
            </div>
            {shownTab === "details" && openConv && (
              <div role="tabpanel" className="flex min-h-0 flex-1 flex-col">
                <CardDetails
                  key={openConv.id}
                  conv={openConv}
                  stages={stages}
                  stage={stageOf(openConv)}
                  note={cards[openConv.id]?.card?.note}
                  updated={updatedLine(cards[openConv.id]?.card)}
                  board={order}
                  move={(column) => requestMove(openConv.id, column)}
                  boards={boards}
                  boardId={folder.id}
                  moveToBoard={(board) => void moveToBoard(openConv.id, board)}
                  open={openConversation}
                  changed={() => load([openConv.id])}
                  tagField={
                    tagging === DETAILS_TAGS ? (
                      <TagInput
                        tags={tags}
                        chosen={tagsOf(openConv.id)}
                        commit={(ids, create) => void setTags(openConv.id, ids, create)}
                        close={() => setTagging(null)}
                      />
                    ) : (
                      <div className="flex flex-wrap items-center gap-1">
                        {tagsOf(openConv.id).map((t) => (
                          <TagChip key={t.id} tag={t} />
                        ))}
                        {!editing && (
                          <Button size="sm" variant="ghost" data-testid="kanban-details-edit-tags" onClick={() => setTagging(DETAILS_TAGS)}>
                            <TagIcon aria-hidden /> {tagsOf(openConv.id).length ? "Edit" : "Add tags"}
                          </Button>
                        )}
                      </div>
                    )
                  }
                />
              </div>
            )}
            {shownTab === "session" && openConv && (
              <div role="tabpanel" data-testid="kanban-session" className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                <SessionPanel />
              </div>
            )}
            {shownTab === "approvals" && openConv && (
              <div role="tabpanel" data-testid="kanban-approvals" className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                <ApprovalsPanel />
              </div>
            )}
            </ConversationRuntime>
          </aside>
        )}
      </div>
      {checking && (
        <RunChecks
          ask={checking}
          move={() => {
            setChecking(null);
            void move(checking.id, checking.column, checking.before);
          }}
          cancel={() => setChecking(null)}
        />
      )}
      {leaving !== null && (
        <SaveChanges
          saving={saving}
          save={async () => {
            if (await saveDraft()) navigate(leaving);
            setLeaving(null);
          }}
          discard={() => {
            setDraft(null);
            setLeaving(null);
            navigate(leaving);
          }}
          cancel={() => setLeaving(null)}
        />
      )}
    </div>
  );
}

/** A card's PRs and MRs to review, each linking out. */
function ReviewLinks({ todos }: { todos: Todo[] }) {
  const reviews = todos.filter((t) => t.kind === "review");
  if (reviews.length === 0) return null;
  return (
    <ul data-testid="kanban-card-reviews" aria-label="To review" className="mt-1 flex flex-col gap-0.5">
      {reviews.map((t) => (
        <li key={t.url} className="min-w-0">
          <a
            href={t.url}
            target="_blank"
            rel="noreferrer"
            data-testid="kanban-card-review"
            className="inline-flex max-w-full items-center gap-1 text-xs font-medium text-blue-700 hover:underline dark:text-blue-300"
          >
            {linkStateLabel(t.state) ? (
              <LinkStateIcon state={t.state} className="size-3" />
            ) : (
              <GitPullRequest aria-hidden className="size-3 shrink-0" />
            )}
            <span className="truncate">Review {t.detail}</span>
            <ExternalLink aria-hidden className="size-3 shrink-0" />
          </a>
        </li>
      ))}
    </ul>
  );
}

/** A saved on/off setting; off when storage is unavailable. */
function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    if (on) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Not kept past this page.
  }
}

/** A move the user asked for that passes prompt gates, waiting on whether the agent should make it. */
interface CheckAsk {
  id: string;
  column: string;
  before?: string;
  title: string;
  /** The stage it would move to, by name. */
  stage: string;
  prompts: Gate[];
  approvals: Gate[];
  /** The board's skills, to name the one a prompt follows. */
  skills: Skill[];
}

type CheckPhase =
  | { at: "ask" }
  | { at: "asking" }
  | { at: "asked" }
  /** `text`: why the agent couldn't be asked. */
  | { at: "failed"; text: string };

/**
 * Asks, before the user's move past prompt gates, whether the card's agent should carry them out.
 * Ask the agent messages it to make the move itself: its kanban_set_status owes the gates, it
 * answers each, and the card moves once they pass. Move anyway moves it now, ungated.
 */
function RunChecks({ ask, move, cancel }: { ask: CheckAsk; move(): void; cancel(): void }) {
  const title = useId();
  const [phase, setPhase] = useState<CheckPhase>({ at: "ask" });

  const request = async () => {
    setPhase({ at: "asking" });
    try {
      const r = await conversationApi("kanban", ask.id, "card/request", { method: "POST", json: { column: ask.column } });
      if (!r.ok) {
        const body = (await r.json().catch(() => null)) as { detail?: string } | null;
        return setPhase({ at: "failed", text: body?.detail ?? `The agent couldn't be asked (${r.status}).` });
      }
      setPhase({ at: "asked" });
    } catch (e) {
      setPhase({ at: "failed", text: `The agent couldn't be asked: ${(e as Error).message}` });
    }
  };

  const names = (gs: Gate[]) => gs.map((g) => `"${g.name}"`).join(", ");
  const busy = phase.at === "asking";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={busy ? undefined : cancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title}
        data-testid="kanban-run-checks"
        data-phase={phase.at}
        className="w-[28rem] max-w-[92vw] rounded-lg border bg-background p-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && !busy && cancel()}
      >
        <h2 id={title} className="flex items-center gap-1.5 font-medium">
          <ShieldCheck className="size-4 shrink-0" aria-hidden />
          Run checks before moving to {ask.stage}?
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          To move on, <span className="font-medium text-foreground">{ask.title}</span> must pass {names(ask.prompts)}. The
          card's agent can carry {ask.prompts.length === 1 ? "it" : "them"} out and move the card once{" "}
          {ask.prompts.length === 1 ? "it passes" : "they pass"}.
          {ask.approvals.length > 0 && <> Moving it anyway counts as the approval for {names(ask.approvals)}.</>}
        </p>
        <ul className="mt-2 space-y-1 text-xs" data-testid="kanban-run-checks-gates">
          {ask.prompts.map((g) => {
            const skill = ask.skills.find((k) => k.id === g.skill)?.name;
            return (
              <li key={g.id} className="truncate">
                <span className="font-medium">{g.name}</span>{" "}
                <span className="text-muted-foreground">
                  {skill ? `follows ${skill}` : ""}
                  {skill && g.prompt ? ": " : ""}
                  {g.prompt}
                </span>
              </li>
            );
          })}
        </ul>
        {phase.at === "asked" && (
          <p className="mt-3 text-sm" role="status" data-testid="kanban-run-checks-asked">
            Asked the agent. The card moves when the checks pass; if they don't, the agent says why in the chat.
          </p>
        )}
        {phase.at === "failed" && (
          <p
            role="alert"
            data-testid="kanban-run-checks-output"
            className="mt-3 rounded border border-destructive/40 bg-destructive/5 p-2 text-xs"
          >
            {phase.text}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          {phase.at === "asked" ? (
            <Button size="sm" autoFocus onClick={cancel}>
              Done
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>
                Cancel
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={move}>
                Move anyway
              </Button>
              <Button size="sm" autoFocus disabled={busy} onClick={() => void request()}>
                {busy ? <Spinner /> : null}
                Ask the agent
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Asks what to do with unsaved board edits before leaving the board. */
function SaveChanges({
  saving,
  save,
  discard,
  cancel,
}: {
  saving: boolean;
  save(): void;
  discard(): void;
  cancel(): void;
}) {
  const title = useId();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={cancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title}
        data-testid="kanban-save-changes"
        className="w-80 rounded-lg border bg-background p-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && cancel()}
      >
        <h2 id={title} className="font-medium">
          Save changes?
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">This board has edits that aren't saved yet.</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
          <Button size="sm" variant="outline" disabled={saving} onClick={discard}>
            Discard
          </Button>
          <Button size="sm" autoFocus disabled={saving} onClick={save}>
            {saving && <Spinner />} Save
          </Button>
        </div>
      </div>
    </div>
  );
}

/** The card panel's width the user dragged it to, or null for the default; kept per browser. */
function useChatWidth(): [number | null, (w: number | null) => void] {
  const [width, setWidth] = useState<number | null>(() => {
    try {
      const n = Number(localStorage.getItem(CHAT_WIDTH_KEY));
      return n >= CHAT_MIN_PX ? n : null;
    } catch {
      return null;
    }
  });
  const save = useCallback((w: number | null) => {
    setWidth(w);
    try {
      if (w === null) localStorage.removeItem(CHAT_WIDTH_KEY);
      else localStorage.setItem(CHAT_WIDTH_KEY, String(Math.round(w)));
    } catch {
      // Not kept past this page.
    }
  }, []);
  return [width, save];
}

/** The card panel's left edge: drag or use the arrow keys to resize it, double-click to reset. */
function ResizeHandle({ width, resize }: { width: number | null; resize: (w: number | null) => void }) {
  const clamp = (el: HTMLElement, w: number) => {
    const room = (el.parentElement?.parentElement?.clientWidth ?? window.innerWidth) - BOARD_MIN_PX;
    return Math.round(Math.max(CHAT_MIN_PX, Math.min(w, room)));
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize chat panel"
      aria-valuenow={width ?? undefined}
      tabIndex={0}
      data-testid="kanban-chat-resize"
      title="Drag to resize, double-click to reset"
      className="absolute inset-y-0 -start-1 z-10 w-2 cursor-col-resize touch-none outline-none hover:bg-primary/30 focus-visible:bg-primary/50 max-md:hidden"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const startX = e.clientX;
        const startW = el.parentElement?.offsetWidth ?? CHAT_MIN_PX;
        const onMove = (m: PointerEvent) => resize(clamp(el, startW + startX - m.clientX));
        const onUp = () => {
          el.removeEventListener("pointermove", onMove);
          el.removeEventListener("pointerup", onUp);
          el.removeEventListener("pointercancel", onUp);
        };
        el.addEventListener("pointermove", onMove);
        el.addEventListener("pointerup", onUp);
        el.addEventListener("pointercancel", onUp);
      }}
      onDoubleClick={() => resize(null)}
      onKeyDown={(e) => {
        const step = e.key === "ArrowLeft" ? 32 : e.key === "ArrowRight" ? -32 : 0;
        if (!step) return;
        e.preventDefault();
        const el = e.currentTarget;
        resize(clamp(el, (el.parentElement?.offsetWidth ?? CHAT_MIN_PX) + step));
      }}
    />
  );
}
