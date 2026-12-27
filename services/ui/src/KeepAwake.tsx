/** Keep-awake holds: the Session tab's row and the Settings → Keep Awake tab. */

import { useEffect, useState } from "react";
import { Coffee } from "lucide-react";

import { Button } from "@/components/ui/button";
import { loadKeepAwake, saveKeepAwakeChoices, type KeepAwakeSettings } from "./client.js";

const BASE_URL = (import.meta.env.VITE_AGENT_HOST_URL ?? "").replace(/\/$/, "");

/** "30 min", "1h", "1h 30 min". */
export function formatIdle(ms: number): string {
  const min = Math.round(ms / 60_000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (!h) return `${m} min`;
  return m ? `${h}h ${m} min` : `${h}h`;
}

/** The hold's end: a time today, else a weekday and time. */
export function formatUntil(until: number, now: number = Date.now()): string {
  const end = new Date(until);
  const time = end.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (end.toDateString() === new Date(now).toDateString()) return time;
  return `${end.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

/** Parse "6, 12 24h" into hours; null on a non-integer. */
export function parseHours(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const hours = parts.map((p) => Number(p.replace(/h$/i, "")));
  return hours.every((h) => Number.isInteger(h)) ? hours : null;
}

export interface KeepAwakeRowProps {
  /** Durations offered, in hours. */
  choices: number[];
  /** The idle window; 0 when the deployment never suspends. */
  idleSuspendMs: number;
  /** The hold's end, absent when not held. */
  until?: number;
  saving: boolean;
  error: string | null;
  onHold: (hours: number) => void;
  onRelease: () => void;
}

/** Shows the idle window and holds the workspace up for a picked duration. */
export function KeepAwakeRow({ choices, idleSuspendMs, until, saving, error, onHold, onRelease }: KeepAwakeRowProps) {
  const held = until !== undefined && until > Date.now();
  return (
    <div className="flex flex-col gap-1.5 text-xs" data-testid="keep-awake">
      {held ? (
        <div className="flex items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 rounded-sm bg-brand/10 px-1.5 py-0.5 font-medium text-brand"
            data-testid="keep-awake-until"
            title="Idle suspend and retention leave this workspace up until then. Stop, Restart and node maintenance still end it."
          >
            <Coffee className="size-3.5" aria-hidden />
            Kept awake until {formatUntil(until)}
          </span>
          <Button variant="ghost" size="xs" disabled={saving} onClick={onRelease} data-testid="keep-awake-release" className="ml-auto">
            Release
          </Button>
        </div>
      ) : idleSuspendMs > 0 ? (
        <p className="text-muted-foreground" data-testid="keep-awake-idle-hint">
          Suspends after {formatIdle(idleSuspendMs)} idle; running processes stop, /workspace is kept.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-muted-foreground">{held ? "Hold from now for" : "Keep awake"}</span>
        {choices.map((h) => (
          <Button
            key={h}
            variant="outline"
            size="xs"
            disabled={saving}
            onClick={() => onHold(h)}
            data-testid={`keep-awake-${h}`}
            title={`Keep the workspace up for ${h}h from now`}
          >
            {h}h
          </Button>
        ))}
      </div>
      {error ? (
        <p className="text-destructive" data-testid="keep-awake-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Keep-awake settings, loaded once; null until loaded or unavailable. */
export function useKeepAwakeSettings(): KeepAwakeSettings | null {
  const [settings, setSettings] = useState<KeepAwakeSettings | null>(null);
  useEffect(() => {
    let alive = true;
    void loadKeepAwake({ baseUrl: BASE_URL }).then((s) => {
      if (alive) setSettings(s);
    });
    return () => {
      alive = false;
    };
  }, []);
  return settings;
}

/** Settings → Keep Awake: the durations the Session tab offers. */
export function KeepAwakeSection() {
  const [settings, setSettings] = useState<KeepAwakeSettings | null>(null);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [loaded, setLoaded] = useState(false);

  const apply = (s: KeepAwakeSettings) => {
    setSettings(s);
    setText(s.choices.join(", "));
  };
  useEffect(() => {
    let alive = true;
    void loadKeepAwake({ baseUrl: BASE_URL }).then((s) => {
      if (!alive) return;
      if (s) apply(s);
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  const save = async (hours: number[] | null) => {
    setSaving(true);
    setMessage(null);
    const res = await saveKeepAwakeChoices({ baseUrl: BASE_URL }, hours);
    setSaving(false);
    if ("error" in res) {
      setMessage({ error: true, text: res.error });
      return;
    }
    apply(res.settings);
    setMessage({ error: false, text: "Saved." });
  };

  const onSave = () => {
    const hours = parseHours(text);
    if (!hours) {
      setMessage({ error: true, text: "Enter whole numbers of hours, separated by commas." });
      return;
    }
    void save(hours);
  };

  if (!loaded) return null;
  const off = !settings || settings.maxHours <= 0;
  return (
    <section data-testid="keep-awake-section" className="flex flex-col gap-3">
      <div>
        <h2 className="font-medium">Keep awake</h2>
        <p className="text-sm text-muted-foreground">
          {off
            ? "Keep-awake is turned off on this deployment."
            : `The Session tab's Keep awake buttons hold a workspace up so it is not suspended while idle. Pick up to six durations, from 1 to ${settings.maxHours} hours.`}
        </p>
      </div>
      {!off && settings.configurable ? (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Durations (hours)</span>
            <input
              data-testid="keep-awake-choices"
              className="w-64 rounded-md border bg-background px-2 py-1 text-sm"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={settings.defaults.join(", ")}
            />
          </label>
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={saving} onClick={onSave} data-testid="keep-awake-save">
              Save
            </Button>
            {settings.custom ? (
              <Button variant="ghost" size="sm" disabled={saving} onClick={() => void save(null)} data-testid="keep-awake-reset">
                Use the defaults ({settings.defaults.join(", ")})
              </Button>
            ) : null}
            {message ? (
              <span className={message.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"} data-testid="keep-awake-message">
                {message.text}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
      {!off && !settings.configurable ? (
        <p className="text-sm text-muted-foreground">Offered: {settings.choices.map((h) => `${h}h`).join(", ")}.</p>
      ) : null}
    </section>
  );
}
