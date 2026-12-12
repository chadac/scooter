/**
 * The "Getting started" checklist chip in the sidebar. It shows the user's tour progress
 * until every required step is done or they dismiss it, and opens their "Getting started"
 * conversation. A user's very first visit, with no conversations yet, opens it for them.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { ListChecks, X } from "lucide-react";

import {
  Button,
  useContribTopic,
  useConversations,
  useConversationsLoaded,
  useOpenConversation,
  useWhoami,
} from "@/src/contrib/sdk";

import { loadTour, openGettingStarted, progress, setDismissed, TITLE, type Tour } from "./gettingStarted";

export default function GettingStartedChip() {
  const me = useWhoami();
  const open = useOpenConversation();
  const loaded = useConversationsLoaded();
  const conversations = useConversations();
  const mine = useMemo(
    () => new Set(conversations.filter((c) => c.owner === me.id).map((c) => c.id)),
    [conversations, me.id],
  );
  const [tour, setTour] = useState<Tour | null>(null);
  const [opening, setOpening] = useState(false);
  const autoStarted = useRef(false);

  // Re-read on each conversation switch, and when the agent marks a step in the open one.
  useEffect(() => {
    if (me.anonymous || !me.id) return;
    let alive = true;
    void loadTour().then((t) => alive && t && setTour(t));
    return () => {
      alive = false;
    };
  }, [me.anonymous, me.id, open]);
  const pushed = useContribTopic<Tour | null>("tour", { load: loadTour });
  useEffect(() => {
    if (pushed) setTour(pushed);
  }, [pushed]);

  const start = async (t: Tour) => {
    setOpening(true);
    const id = await openGettingStarted(t, mine);
    setOpening(false);
    if (id) setTour({ ...t, conversation_id: id, started: true });
  };

  // First visit: no tour yet and no conversations of their own.
  useEffect(() => {
    if (!tour || tour.started || !loaded || mine.size > 0 || autoStarted.current) return;
    autoStarted.current = true;
    void start(tour);
  }, [tour, loaded, mine.size]);

  if (!tour || tour.dismissed || tour.finished || tour.steps.length === 0) return null;
  const { done, total } = progress(tour);
  const current = tour.conversation_id !== null && tour.conversation_id === open;

  return (
    <div
      data-testid="tour-chip"
      data-current={current || undefined}
      className="group flex items-center gap-1 rounded-md border bg-background/60 pr-1 data-[current]:border-primary/40"
    >
      <button
        type="button"
        data-testid="tour-chip-open"
        disabled={opening || !loaded}
        onClick={() => void start(tour)}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm hover:text-foreground"
      >
        <ListChecks className="size-4 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{TITLE}</span>
        <span data-testid="tour-chip-progress" className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {done} of {total}
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        data-testid="tour-chip-dismiss"
        aria-label="Hide the Getting started checklist"
        title="Hide"
        onClick={() => {
          setTour({ ...tour, dismissed: true });
          void setDismissed(true);
        }}
        className="text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
      >
        <X className="size-3.5" aria-hidden />
      </Button>
    </div>
  );
}
