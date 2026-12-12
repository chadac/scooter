/**
 * /getting-started: a link anyone can be sent. It opens the signed-in user's own
 * "Getting started" conversation, creating it if they never had one or deleted it.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import { ErrorState, Spinner, useConversations, useConversationsLoaded, useWhoami } from "@/src/contrib/sdk";

import { loadTour, openGettingStarted, TITLE } from "./gettingStarted";

export default function GettingStarted() {
  const me = useWhoami();
  const loaded = useConversationsLoaded();
  const conversations = useConversations();
  const mine = useMemo(
    () => new Set(conversations.filter((c) => c.owner === me.id).map((c) => c.id)),
    [conversations, me.id],
  );
  const [failed, setFailed] = useState(false);
  const went = useRef(false);

  useEffect(() => {
    if (!loaded || !me.id || went.current) return;
    went.current = true;
    void (async () => {
      const tour = await loadTour();
      if (!tour || (await openGettingStarted(tour, mine)) === null) setFailed(true);
    })();
  }, [loaded, me.id, mine]);

  if (failed || me.anonymous) {
    return (
      <div className="p-6">
        <ErrorState
          data-testid="getting-started-error"
          title={`Couldn't open your ${TITLE} conversation.`}
          error={me.anonymous ? "Sign in first: the tour is kept per user." : "Reload the page to try again."}
        />
      </div>
    );
  }
  return (
    <div data-testid="getting-started" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
      <Spinner /> Opening your {TITLE} conversation…
    </div>
  );
}
