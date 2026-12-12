/**
 * Hosts for contrib Session-tab sections (`ui.panel`), sidebar items (`ui.sidebar`), thread headers (`ui.threadHeader`) and
 * fenced-block renderers (`ui.markdownFences`). All load lazily from the same module table as settings
 * tabs, and both are contained: a missing entry, a chunk that fails to load, or a
 * render that throws shows an error in that tab or block only.
 */

import { Component, Suspense, type ReactNode } from "react";

import { ErrorState } from "@/components/ui/error-state";
import { Spinner } from "@/components/ui/spinner";

import type { MarkdownFenceProps, PanelProps } from "./contrib/sdk.js";
import type { ContribMarkdownFence, ContribPanel, ContribSidebarItem } from "./contribTypes.js";
import { contribSidebar, contribThreadHeaders } from "./contribManifest.js";
import { lazyContrib } from "./contribTabs.js";

class Boundary extends Component<{ children: ReactNode; what: string; testId: string }, { error: unknown }> {
  state = { error: null as unknown };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch(error: unknown) {
    console.warn(`[ui] ${this.props.what} failed:`, error);
  }

  render() {
    if (this.state.error === null) return this.props.children;
    const e = this.state.error;
    return <Failed what={this.props.what} testId={this.props.testId} error={e instanceof Error ? e : String(e)} />;
  }
}

function Failed({ what, testId, error }: { what: string; testId: string; error: string | Error }) {
  return <ErrorState variant="boxed" data-testid={testId} title={`${what} failed to load.`} error={error} />;
}

const outOfStep = (entry: string) =>
  `${entry} is not in this UI build; the UI image and the contrib manifest are out of step.`;

/** One contrib's Session-tab section body. */
export function ContribPanelBody({ panel, setCount }: { panel: ContribPanel } & PanelProps) {
  const Panel = lazyContrib<PanelProps>(panel.entry);
  const what = `The ${panel.label} section`;
  if (!Panel) return <Failed what={what} testId="contrib-panel-error" error={outOfStep(panel.entry)} />;
  return (
    <Boundary what={what} testId="contrib-panel-error">
      <Suspense
        fallback={
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Loading {panel.label}…
          </div>
        }
      >
        <Panel setCount={setCount} />
      </Suspense>
    </Boundary>
  );
}

/** One contrib's sidebar item; it draws nothing while loading. */
function ContribSidebarItemBody({ item }: { item: ContribSidebarItem }) {
  const Item = lazyContrib<object>(item.entry);
  const what = `The ${item.label} item`;
  if (!Item) return <Failed what={what} testId="contrib-sidebar-error" error={outOfStep(item.entry)} />;
  return (
    <Boundary what={what} testId="contrib-sidebar-error">
      <Suspense fallback={null}>
        <Item />
      </Suspense>
    </Boundary>
  );
}

/** Every enabled contrib's sidebar item, in order. */
export function ContribSidebarItems() {
  const items = Object.values(contribSidebar()).sort((a, b) => a.order - b.order || a.contrib.localeCompare(b.contrib));
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col">
      {items.map((i) => (
        <div key={i.contrib} data-testid={`contrib-sidebar-${i.contrib}`} data-tour={`sidebar.${i.contrib}`} className="px-3 pb-2 empty:hidden">
          <ContribSidebarItemBody item={i} />
        </div>
      ))}
    </div>
  );
}

/** Every enabled contrib's thread header, in order; each draws nothing where it has nothing to say. */
export function ContribThreadHeaders() {
  const items = Object.values(contribThreadHeaders()).sort((a, b) => a.order - b.order || a.contrib.localeCompare(b.contrib));
  if (items.length === 0) return null;
  return (
    // Hidden, margin and all, while every header draws nothing.
    <div data-slot="contrib-thread-headers" className="mb-6 flex flex-col gap-4 [&:not(:has(>div:not(:empty)))]:hidden">
      {items.map((i) => (
        <div key={i.contrib} data-testid={`contrib-thread-header-${i.contrib}`} className="empty:hidden">
          <ContribSidebarItemBody item={i} />
        </div>
      ))}
    </div>
  );
}

/** One fenced block drawn by the contrib that claimed its language. */
export function ContribFence({ fence, lang, body }: { fence: ContribMarkdownFence; lang: string } & MarkdownFenceProps) {
  const Fence = lazyContrib<MarkdownFenceProps>(fence.entry);
  const what = `The ${lang} block`;
  if (!Fence) return <Failed what={what} testId="contrib-fence-error" error={outOfStep(fence.entry)} />;
  return (
    <Boundary what={what} testId="contrib-fence-error">
      <Suspense fallback={<Spinner />}>
        <Fence body={body} />
      </Suspense>
    </Boundary>
  );
}

// assistant-ui reads a fence's language with /language-(\w+)/, which stops at a hyphen,
// so each claimed language is rewritten to a hyphen-free token before parsing. A
// language has no "_", so mapping "-" to "_" keeps distinct languages distinct.
const fenceToken = (lang: string) => `contribfence_${lang.replace(/-/g, "_")}`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Rewrite each opening fence of a claimed language to its token. */
export function preprocessFences(text: string, langs: readonly string[]): string {
  if (langs.length === 0) return text;
  const re = new RegExp(`^([ \\t]{0,3}(?:\`{3,}|~{3,}))[ \\t]*(${langs.map(escapeRe).join("|")})[ \\t]*$`, "gm");
  return text.replace(re, (_m, open: string, lang: string) => `${open}${fenceToken(lang)}`);
}

type FenceComponents = Record<string, { SyntaxHighlighter: (p: { code: string }) => ReactNode; CodeHeader: () => null }>;

/** assistant-ui's `componentsByLanguage` for the claimed languages: the body, no code header. */
export function fenceComponents(fences: Record<string, ContribMarkdownFence>): FenceComponents {
  return Object.fromEntries(
    Object.entries(fences).map(([lang, fence]) => [
      fenceToken(lang),
      {
        SyntaxHighlighter: ({ code }: { code: string }) => <ContribFence fence={fence} lang={lang} body={code} />,
        CodeHeader: () => null,
      },
    ]),
  );
}
