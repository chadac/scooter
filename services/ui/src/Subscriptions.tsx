/** What the current conversation listens for, with its unread count. */

import { useCallback, useEffect, useState } from "react";
import { BellOff, ChevronDown, ChevronRight, X } from "lucide-react";

import { loadSubscriptions, unsubscribe, type Subscription } from "./client.js";
import { useSessions } from "./sessions.js";
import { SourceBadge } from "./sourceIcon.js";
import { Button } from "@/components/ui/button";

const BASE_URL = (import.meta.env.VITE_AGENT_HOST_URL ?? "").replace(/\/$/, "");

/** How often the panel re-reads, since the agent subscribes mid-run. */
const POLL_MS = 15_000;

/** "github.ci.failed on chadac-me/scooter#12", with the resource's kind prefix dropped. */
export function subscriptionLabel(s: Subscription): string {
  const what = s.resource.replace(/^[a-z]+:[a-z_]+:/, "").replace(/^(job|subagent|sandbox|broker|timer):/, "$1 ");
  // A conversation's own source (sandbox:self) needs no resource.
  return s.resource && !s.resource.endsWith(":self") ? `${s.topic} on ${what}` : s.topic;
}

/** Short state words: wake / inbox / muted, once, waiting. */
export function subscriptionTags(s: Subscription, now = Date.now()): string[] {
  const tags = [s.delivery === "off" ? "muted" : s.delivery];
  if (s.once) tags.push("once");
  if (s.createdBy === "implicit") tags.push("auto");
  if (s.deadlineAt !== undefined) tags.push(`waiting ${Math.max(1, Math.round((s.deadlineAt - now) / 60_000))}m`);
  return tags;
}

/** Pure in its props, so tests need no fetch. */
export function SubscriptionsPanel({
  subscriptions,
  unread,
  onStop,
}: {
  subscriptions: Subscription[];
  unread: number;
  onStop: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (subscriptions.length === 0) return null;
  const active = subscriptions.filter((s) => s.delivery !== "off").length;
  return (
    <div className="border-t text-sm" data-testid="subscriptions">
      <Button
        variant="ghost"
        size="sm"
        className="w-full justify-between text-muted-foreground phone:h-11"
        onClick={() => setOpen(!open)}
        data-testid="subscriptions-toggle"
        aria-expanded={open}
      >
        <span>
          Subscriptions ({active}){unread > 0 ? ` · ${unread} unread` : ""}
        </span>
        {open ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
      </Button>
      {open && (
        <ul className="px-2 pb-2">
          {subscriptions.map((s) => (
            <li
              key={s.id}
              data-testid="subscription"
              className={`group flex items-center gap-2 rounded px-2 py-1 hover:bg-accent phone:min-h-11 ${s.delivery === "off" ? "opacity-60" : ""}`}
              title={`${s.id}: ${subscriptionLabel(s)}`}
            >
              {s.delivery === "off" ? (
                <BellOff aria-hidden className="size-3.5 shrink-0" />
              ) : (
                <SourceBadge source={s.topic.split(".")[0]} />
              )}
              <span className="min-w-0 flex-1 truncate">{subscriptionLabel(s)}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{subscriptionTags(s).join(" · ")}</span>
              {s.delivery !== "off" && (
                <button
                  type="button"
                  className="flex shrink-0 items-center justify-center opacity-0 group-hover:opacity-100 focus:opacity-100 phone:-me-2 phone:size-11 phone:opacity-100"
                  onClick={() => onStop(s.id)}
                  aria-label={s.createdBy === "implicit" ? `Mute ${subscriptionLabel(s)}` : `Stop ${subscriptionLabel(s)}`}
                  data-testid="subscription-stop"
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function Subscriptions() {
  const { sessions, currentId } = useSessions();
  // A new conversation's local key isn't a server id.
  const serverId = sessions.find((x) => x.id === currentId)?.serverId;
  const [state, setState] = useState<{ subscriptions: Subscription[]; unread: number }>({ subscriptions: [], unread: 0 });

  const refresh = useCallback(async () => {
    if (!serverId) return setState({ subscriptions: [], unread: 0 });
    setState(await loadSubscriptions({ baseUrl: BASE_URL }, serverId));
  }, [serverId]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const onStop = (id: string) => {
    if (!serverId) return;
    void unsubscribe({ baseUrl: BASE_URL }, serverId, id).then(() => refresh());
  };

  return <SubscriptionsPanel key={serverId ?? "new"} {...state} onStop={onStop} />;
}
