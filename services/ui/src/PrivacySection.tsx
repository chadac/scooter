/** Settings → Privacy: what private conversations do with messages from bots. */

import { useCallback, useEffect, useState } from "react";

import { agentHostConfig } from "./config.js";
import { loadUserPrivacy, setAutomatedSenders, type AutomatedPolicy, type UserPrivacyView } from "./client.js";
import { cn } from "@/lib/utils";

export const AUTOMATED_CHOICES: ReadonlyArray<{ policy: AutomatedPolicy; label: string; description: string }> = [
  {
    policy: "trust",
    label: "Deliver and trust",
    description:
      "Bot messages reach the agent at once and keep the conversation acting as you. Bot text is often built from other people's input, such as a pull request title in a CI comment.",
  },
  {
    policy: "hold",
    label: "Ask me",
    description: "Hold each bot message for your approval, like messages from people.",
  },
  {
    policy: "untrusted",
    label: "Deliver as untrusted",
    description: "Bot messages reach the agent at once, but the conversation stops using your credentials.",
  },
  { policy: "drop", label: "Drop", description: "Bot messages never reach the agent." },
];

export function PrivacySection() {
  const [view, setView] = useState<UserPrivacyView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setView(await loadUserPrivacy(agentHostConfig));
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const choose = async (policy: AutomatedPolicy | null) => {
    setBusy(true);
    setError(null);
    try {
      await setAutomatedSenders(agentHostConfig, policy);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="font-medium">Automated senders</h2>
        <p className="text-sm text-muted-foreground">
          In a private conversation, a message from anyone else waits for you to deliver or drop it. Choose
          what happens to messages from bots and apps (CI, Dependabot, Slack apps).
        </p>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : !view ? (
        <p className="text-sm text-destructive">Couldn't load your privacy settings.</p>
      ) : (
        <AutomatedSendersChoice view={view} busy={busy} onChoose={(p) => void choose(p)} />
      )}
    </section>
  );
}

/** The four choices, the current one checked, and a way back to the default. */
export function AutomatedSendersChoice({
  view,
  busy,
  onChoose,
}: {
  view: UserPrivacyView;
  busy: boolean;
  onChoose: (policy: AutomatedPolicy | null) => void;
}) {
  const effective = view.automatedSenders ?? view.default;
  return (
    <>
      <ul role="radiogroup" aria-label="Automated senders" className="flex flex-col gap-2">
        {AUTOMATED_CHOICES.map((c) => (
          <li key={c.policy} className="list-none">
            <button
              type="button"
              role="radio"
              aria-checked={effective === c.policy}
              data-testid={`automated-${c.policy}`}
              disabled={busy || !view.configurable}
              onClick={() => onChoose(c.policy)}
              className={cn(
                "flex w-full flex-col items-start gap-1 rounded-md border p-3 text-left disabled:opacity-60",
                effective === c.policy && "border-primary bg-primary/5",
              )}
            >
              <span className="font-medium">
                {c.label}
                {view.default === c.policy && (
                  <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">default</span>
                )}
              </span>
              <span className="text-sm text-foreground/80">{c.description}</span>
            </button>
          </li>
        ))}
      </ul>
      {!view.configurable ? (
        <p className="text-xs text-muted-foreground">This deployment has no database, so its default applies.</p>
      ) : (
        view.automatedSenders !== null && (
          <button
            type="button"
            data-testid="automated-reset"
            disabled={busy}
            onClick={() => onChoose(null)}
            className="self-start text-xs text-muted-foreground underline"
          >
            Use the deployment's default
          </button>
        )
      )}
    </>
  );
}
