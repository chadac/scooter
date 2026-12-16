/**
 * The welcome at the top of the user's "Getting started" conversation. It shows the
 * deployment's intro the moment the conversation opens, so there is something to read
 * while the agent's workspace starts and it prepares the tour.
 */

import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";

import { Markdown, useContribTopic, useOpenConversation } from "@/src/contrib/sdk";

import { loadTour, type Tour } from "./gettingStarted";

export default function Welcome() {
  const open = useOpenConversation();
  const [tour, setTour] = useState<Tour | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void loadTour().then((t) => alive && setTour(t));
    return () => {
      alive = false;
    };
  }, [open]);
  const pushed = useContribTopic<Tour | null>("tour", { load: loadTour });
  useEffect(() => {
    if (pushed) setTour(pushed);
  }, [pushed]);

  if (!open || !tour || tour.conversation_id !== open || !tour.intro.trim()) return null;
  return (
    <section
      data-testid="tour-welcome"
      className="rounded-xl border bg-card px-5 py-4 text-card-foreground shadow-sm"
    >
      <div className="mb-2 flex items-center gap-2 text-sm font-medium text-muted-foreground">
        <Sparkles className="size-4" aria-hidden />
        Getting started
      </div>
      <Markdown text={tour.intro} />
      <p className="mt-3 text-sm text-muted-foreground">Your agent will say hello just below in a moment.</p>
    </section>
  );
}
