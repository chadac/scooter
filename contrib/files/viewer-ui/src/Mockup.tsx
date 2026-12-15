import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Code2, Eye, Maximize2, PanelsTopLeft, X } from "lucide-react";
import { CodeBlock } from "./CodeBlock";
import { api } from "./api";
import { frameDoc } from "./HtmlPane";
import { useDarkTheme } from "./media";

export type MockupOpts = { title?: string; width?: number; height?: number };

/** An HTML mockup, framed like an HTML file and styled with Scooter's kit. */
export function Mockup({
  path,
  html,
  opts,
  withSource = true,
}: {
  path: string;
  html: string;
  opts: MockupOpts;
  withSource?: boolean;
}) {
  const dark = useDarkTheme();
  const [doc, setDoc] = useState<string | null>(null);
  const [source, setSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [fit, setFit] = useState(0);
  const [h, setH] = useState(opts.height ?? startHeight(opts.width));
  const shown = useRef(h);
  useEffect(() => {
    shown.current = h;
  }, [h]);
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let live = true;
    frameDoc(path, html, kitHead(dark)).then((d) => live && setDoc(d));
    return () => {
      live = false;
    };
  }, [path, html, dark]);

  useEffect(() => {
    if (opts.height) return setH(opts.height);
    let last = { h: 0, over: 0 };
    const onMsg = (e: MessageEvent) => {
      const n = (e.data as { scooterMockupHeight?: unknown } | null)?.scooterMockupHeight;
      if (e.source !== frame.current?.contentWindow || typeof n !== "number" || n <= 0) return;
      const cur = shown.current;
      const over = n - cur;
      // The same overflow after growing: the page follows its viewport, so stop.
      if (over > 0 && last.over === over && last.h !== cur) return;
      last = { h: cur, over };
      setH(Math.min(n, 4000));
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [opts.height]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFit(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [source]);

  // A fixed viewport (a phone's 390) scales down to the column, never up.
  const width = opts.width ?? fit;
  const scale = opts.width && fit ? Math.min(1, fit / opts.width) : 1;
  const label = opts.title || path.split("/").pop() || "Mockup";

  return (
    <span className="not-prose my-4 block overflow-hidden rounded-lg border border-border" data-mockup>
      <span className="flex items-center gap-2 border-b border-border bg-muted/50 px-3 py-1 font-sans text-xs text-muted-foreground">
        <PanelsTopLeft className="size-3.5 shrink-0" />
        <span className="truncate font-medium">{label}</span>
        {opts.width && <span className="opacity-70">{opts.width}px</span>}
        <span className="ml-auto flex items-center gap-1">
          {scale < 1 && !source && (
            <button className="icon-btn size-6" onClick={() => setExpanded(true)} title="Expand">
              <Maximize2 className="size-3.5" />
            </button>
          )}
          {withSource && (
            <button
              className="icon-btn size-6"
              onClick={() => setSource((s) => !s)}
              title={source ? "Show mockup" : "Show source"}
            >
              {source ? <Eye className="size-3.5" /> : <Code2 className="size-3.5" />}
            </button>
          )}
        </span>
      </span>
      {source ? (
        <CodeBlock lang="html" code={html} />
      ) : (
        <span ref={box} className="block bg-background" style={{ height: h * scale }}>
          {doc !== null && width > 0 && (
            <MockupFrame ref={frame} label={label} doc={doc} width={width} height={h} scale={scale} />
          )}
        </span>
      )}
      {expanded && doc !== null && (
        <Expanded label={label} doc={doc} width={width} height={h} onClose={() => setExpanded(false)} />
      )}
    </span>
  );
}

function MockupFrame({
  ref,
  label,
  doc,
  width,
  height,
  scale,
}: {
  ref?: React.Ref<HTMLIFrameElement>;
  label: string;
  doc: string;
  width: number;
  height: number;
  scale: number;
}) {
  return (
    <iframe
      ref={ref}
      title={label}
      // No allow-same-origin: an opaque origin, cut off from the viewer.
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={doc}
      className="block border-0"
      style={{ width, height, transform: `scale(${scale})`, transformOrigin: "0 0" }}
    />
  );
}

/** The mockup over the whole window, as large as it fits. */
function Expanded({ label, doc, width, height, onClose }: { label: string; doc: string; width: number; height: number; onClose: () => void }) {
  const [vw, setVw] = useState(window.innerWidth);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onResize = () => setVw(window.innerWidth);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [onClose]);
  const scale = Math.min(1, (vw - 48) / width);
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col bg-black/60 p-6" data-mockup-expanded onClick={onClose}>
      <div className="mx-auto flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-border px-3 py-1 font-sans text-xs text-muted-foreground">
          <span className="truncate font-medium">{label}</span>
          <span className="opacity-70">{width}px{scale < 1 ? ` at ${Math.round(scale * 100)}%` : ""}</span>
          <button className="icon-btn ml-auto size-6" onClick={onClose} title="Close">
            <X className="size-3.5" />
          </button>
        </div>
        <div className="min-h-0 overflow-auto">
          <div style={{ width: width * scale, height: height * scale }}>
            <MockupFrame label={label} doc={doc} width={width} height={height} scale={scale} />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// Pages start at a screen's height for their width; snippets shrink to fit.
const startHeight = (width?: number) => (width ? Math.round(Math.min(1000, Math.max(400, width * 0.625))) : 400);

/** A mockup kept in its own `.html` file, embedded with `![title](x.html)`. */
export function MockupFile({ path, alt, title }: { path: string; alt?: string; title?: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => {
    let live = true;
    // /api/file, not /api/raw: raw never serves HTML from the viewer's origin.
    api.file(path).then(
      (f) => live && (f.renderer === "html" ? setHtml(f.body) : setFailed("not an HTML file")),
      (e: unknown) => live && setFailed(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [path]);
  if (failed) return <span className="font-sans text-sm text-destructive">Couldn't load mockup {path}: {failed}</span>;
  if (html === null) return null;
  const opts = mockupOpts(title);
  return <Mockup path={path} html={html} opts={{ ...opts, title: opts.title || alt || undefined }} withSource={false} />;
}

const ATTR = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g;

/** A fence's or image title's `title="…" width=720 height=320`. */
export function mockupOpts(meta = ""): MockupOpts {
  const out: MockupOpts = {};
  for (const m of meta.matchAll(ATTR)) {
    const v = m[2] ?? m[3] ?? m[4] ?? "";
    if (m[1] === "title") out.title = v;
    else if ((m[1] === "width" || m[1] === "height") && Number(v) > 0) out[m[1]] = Number(v);
  }
  return out;
}

/** Whether an image source is a mockup file to frame. */
export const isMockupFile = (src: string) => /\.html?(?:[?#].*)?$/i.test(src);

// Classes in components, so Tailwind utilities still override them.
const KIT_CSS = `
@layer theme, base, components, utilities;
/* Defaults, for a viewer with no theme to copy. */
:root { --background: #fafaf9; --foreground: #1c1917; --card: #fff; --card-foreground: #1c1917;
  --primary: #1c1917; --primary-foreground: #fafaf9; --muted: #f5f5f4; --muted-foreground: #78716c;
  --accent: #f5f5f4; --accent-foreground: #1c1917; --border: #e7e5e4; --input: #e7e5e4;
  --destructive: #dc2626; --success: #16a34a; --warning: #d97706; --brand: #2563eb; --brand-foreground: #fff;
  --sidebar: #f5f5f4; --sidebar-foreground: #1c1917; --sidebar-border: #e7e5e4; --radius: 0.625rem; }
html.dark { --background: #1c1917; --foreground: #e7e5e4; --card: #292524; --card-foreground: #e7e5e4;
  --primary: #e7e5e4; --primary-foreground: #1c1917; --muted: #292524; --muted-foreground: #a8a29e;
  --accent: #292524; --accent-foreground: #e7e5e4; --border: #44403c; --input: #44403c;
  --destructive: #f87171; --success: #4ade80; --warning: #fbbf24; --brand: #60a5fa; --brand-foreground: #1c1917;
  --sidebar: #292524; --sidebar-foreground: #e7e5e4; --sidebar-border: #44403c; }
@layer base {
  html { color-scheme: light; }
  html.dark { color-scheme: dark; }
  body {
    margin: 0; padding: 16px;
    background: var(--background); color: var(--foreground);
    font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  /* A full page fills the frame edge to edge. */
  body:has(> :is(.h-dvh, .h-screen, .min-h-dvh, .min-h-screen, [data-page])) { padding: 0; }
}
@layer components {
  .card { background: var(--card); color: var(--card-foreground); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 12px 14px; }
  .badge { display: inline-flex; align-items: center; gap: 4px; border-radius: 999px; padding: 1px 8px;
    font-size: 12px; font-weight: 500; background: var(--muted); color: var(--muted-foreground); }
  .badge.ok { background: color-mix(in srgb, var(--success) 15%, transparent); color: var(--success); }
  .badge.warn { background: color-mix(in srgb, var(--warning) 15%, transparent); color: var(--warning); }
  .badge.danger { background: color-mix(in srgb, var(--destructive) 15%, transparent); color: var(--destructive); }
  .badge.brand { background: color-mix(in srgb, var(--brand) 15%, transparent); color: var(--brand); }
  .btn { display: inline-flex; align-items: center; gap: 6px; border-radius: calc(var(--radius) - 2px);
    padding: 6px 12px; font: 500 12px/1.4 inherit; border: 1px solid var(--border);
    background: var(--card); color: var(--foreground); cursor: pointer; }
  .btn.primary { background: var(--primary); color: var(--primary-foreground); border-color: transparent; }
  .btn.ghost { background: transparent; border-color: transparent; color: var(--muted-foreground); }
  .btn.danger { background: var(--destructive); color: #fff; border-color: transparent; }
  .input { display: block; width: 100%; box-sizing: border-box; border: 1px solid var(--input);
    border-radius: calc(var(--radius) - 2px); padding: 6px 10px; font: inherit;
    background: var(--background); color: var(--foreground); }
  .sidebar { background: var(--sidebar); color: var(--sidebar-foreground);
    border-right: 1px solid var(--sidebar-border); padding: 12px; }
  .chat { background: var(--chat, var(--background)); padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .chat .user { align-self: flex-end; max-width: 80%; background: var(--muted); border-radius: var(--radius); padding: 8px 12px; }
  .chat .agent { max-width: 90%; }
  .muted { color: var(--muted-foreground); }
}`;

// Scooter's tokens as Tailwind colours, as in the viewer's own index.css.
const TOKENS = [
  "background", "foreground", "card", "card-foreground", "popover", "popover-foreground", "primary",
  "primary-foreground", "secondary", "secondary-foreground", "muted", "muted-foreground", "accent",
  "accent-foreground", "destructive", "success", "warning", "border", "input", "ring", "sidebar",
  "sidebar-foreground", "sidebar-primary", "sidebar-primary-foreground", "sidebar-accent",
  "sidebar-accent-foreground", "sidebar-border", "sidebar-ring", "brand", "brand-foreground",
  "status-active", "header", "chat",
];
const TW_THEME = `@custom-variant dark (&:is(.dark *));
@theme inline { ${TOKENS.map((t) => `--color-${t}: var(--${t});`).join(" ")} }`;

const TAILWIND = "https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4";

// Reports the content's height, so the viewer sizes the frame to fit.
const SIZER = `<script>
addEventListener("DOMContentLoaded", () => {
  const send = () => parent.postMessage({ scooterMockupHeight: Math.ceil(document.body.getBoundingClientRect().bottom
    + parseFloat(getComputedStyle(document.body).marginBottom)) }, "*");
  new ResizeObserver(send).observe(document.body);
  send();
});
</script>`;

/** The kit for a frame: the viewer's current theme tokens, Scooter classes and Tailwind. */
function kitHead(dark: boolean): string {
  // The live theme, so mockups follow it; :root:root beats defaults.
  const css = getComputedStyle(document.documentElement);
  const vars = [...TOKENS, "radius"]
    .map((t) => [t, css.getPropertyValue(`--${t}`).trim()])
    .filter(([, v]) => v)
    .map(([t, v]) => `--${t}: ${v};`)
    .join(" ");
  return `<style>${KIT_CSS}
:root:root { ${vars} }</style>
<style type="text/tailwindcss">${TW_THEME}</style>
<script>document.documentElement.classList.toggle("dark", ${dark});</script>
<script src="${TAILWIND}"></script>${SIZER}`;
}
