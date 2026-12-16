"use client";

import "@assistant-ui/react-markdown/styles/dot.css";

import {
  type CodeHeaderProps,
  MarkdownTextPrimitive,
  unstable_memoizeMarkdownComponents as memoizeMarkdownComponents,
  useIsMarkdownCodeBlock,
} from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";
import remarkDropHtmlComments from "@/src/remarkDropHtmlComments";
import { type FC, memo, useState } from "react";
import { CheckIcon, CopyIcon, ImageOffIcon } from "lucide-react";

import { MediaImage } from "@/components/assistant-ui/media-gallery";
import { SyntaxHighlighter } from "@/components/assistant-ui/syntax-highlighter";
import { classifyImageSrc, markdownUrlTransform, remoteImageConsent, useRemoteImageAllowed } from "@/src/markdownImagePolicy";

import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import { cn } from "@/lib/utils";
import { contribMarkdownFences } from "@/src/contribManifest";
import { fenceComponents, preprocessFences } from "@/src/contribPanels";
import { contribSyntax } from "@/src/contribSyntax";

// Fenced blocks whose language an enabled contrib claims (`ui.markdownFences`) render
// through that contrib. The manifest is loaded before first paint and fixed after.
let fences: { preprocess: (t: string) => string; components: ReturnType<typeof fenceComponents> } | undefined;
const contribFences = () => {
  if (!fences) {
    const claimed = contribMarkdownFences();
    const langs = Object.keys(claimed);
    fences = { preprocess: (t) => preprocessFences(t, langs), components: fenceComponents(claimed) };
  }
  return fences;
};

// Contrib syntax (`ui.markdownSyntax`): remark plugins and element components.
type SyntaxProps = Pick<Parameters<typeof MarkdownTextPrimitive>[0], "remarkPlugins" | "components">;
let syntax: Required<SyntaxProps> | undefined;
const contribMarkdown = () =>
  (syntax ??= {
    remarkPlugins: [...baseRemarkPlugins, ...contribSyntax().remarkPlugins],
    components: memoizeMarkdownComponents({ ...baseComponents, ...contribSyntax().components }),
  });

const MarkdownTextImpl = () => {
  return (
    <MarkdownTextPrimitive
      remarkPlugins={contribMarkdown().remarkPlugins}
      urlTransform={markdownUrlTransform}
      preprocess={contribFences().preprocess}
      className="aui-md text-[15px] desk:text-base"
      components={contribMarkdown().components}
      componentsByLanguage={contribFences().components}
      defer
    />
  );
};

export const MarkdownText = memo(MarkdownTextImpl);

const CodeHeader: FC<CodeHeaderProps> = ({ language, code }) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const onCopy = () => {
    if (!code || isCopied) return;
    copyToClipboard(code);
  };

  return (
    <div className="aui-code-header-root border-border/50 bg-muted/50 mt-3 flex items-center justify-between rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs">
      <span className="aui-code-header-language text-muted-foreground font-medium lowercase">
        {language}
      </span>
      <TooltipIconButton tooltip="Copy" onClick={onCopy}>
        {!isCopied && (
          <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
        )}
        {isCopied && (
          <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
        )}
      </TooltipIconButton>
    </div>
  );
};

const useCopyToClipboard = ({
  copiedDuration = 3000,
}: {
  copiedDuration?: number;
} = {}) => {
  const [isCopied, setIsCopied] = useState<boolean>(false);

  const copyToClipboard = (value: string) => {
    if (!value || typeof navigator === "undefined" || !navigator.clipboard) {
      return;
    }

    navigator.clipboard.writeText(value).then(
      () => {
        setIsCopied(true);
        setTimeout(() => setIsCopied(false), copiedDuration);
      },
      () => {},
    );
  };

  return { isCopied, copyToClipboard };
};

/** The agent-host API base the assets route is served under ("" in prod). */
const ASSET_BASE_URL = (import.meta.env.VITE_AGENT_HOST_URL ?? "").replace(/\/$/, "");

/**
 * A markdown image. Only the conversation's own assets and inline raster data load by
 * default; a remote image waits for the reader to load it, and a workspace path says where
 * the file is (see markdownImagePolicy).
 */
const MarkdownImage: FC<{ src?: string | Blob; alt?: string }> = ({ src, alt }) => {
  const verdict = classifyImageSrc(typeof src === "string" ? src : undefined, ASSET_BASE_URL);
  const remoteSrc = verdict.kind === "remote" ? verdict.src : "";
  const allowedRemote = useRemoteImageAllowed(remoteSrc);
  const label = alt?.trim() || "image";

  if (verdict.kind === "allow") return <MediaImage src={verdict.src} alt={alt ?? ""} />;
  if (verdict.kind === "remote" && allowedRemote) return <MediaImage src={verdict.src} alt={alt ?? ""} />;

  const chip = "aui-md-img-blocked bg-muted text-muted-foreground my-1 inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 align-middle text-xs";
  if (verdict.kind === "remote") {
    return (
      <span data-slot="md-image-blocked" className={chip}>
        <ImageOffIcon className="size-3.5 shrink-0" />
        <span className="truncate">
          {label} · {verdict.host}
        </span>
        <button
          type="button"
          className="text-primary hover:text-primary/80 shrink-0 font-medium underline underline-offset-2"
          onClick={() => remoteImageConsent.allow(verdict.src)}
        >
          Load image
        </button>
      </span>
    );
  }
  return (
    <span data-slot="md-image-unavailable" className={chip} title={verdict.kind === "local" ? verdict.path : undefined}>
      <ImageOffIcon className="size-3.5 shrink-0" />
      <span className="truncate">
        {label}
        {verdict.kind === "local" ? ` (${verdict.path})` : ""}
      </span>
    </span>
  );
};

const baseRemarkPlugins = [remarkGfm, remarkDropHtmlComments];

const baseComponents: Parameters<typeof memoizeMarkdownComponents>[0] = {
  img: MarkdownImage,
  h1: ({ className, ...props }) => (
    <h1
      className={cn(
        "aui-md-h1 mt-5 mb-2 scroll-m-20 text-xl font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h2: ({ className, ...props }) => (
    <h2
      className={cn(
        "aui-md-h2 mt-5 mb-2 scroll-m-20 text-lg font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h3: ({ className, ...props }) => (
    <h3
      className={cn(
        "aui-md-h3 mt-4 mb-1.5 scroll-m-20 text-base font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h4: ({ className, ...props }) => (
    <h4
      className={cn(
        "aui-md-h4 mt-3.5 mb-1 scroll-m-20 text-base font-medium first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h5: ({ className, ...props }) => (
    <h5
      className={cn(
        "aui-md-h5 mt-3 mb-1 text-sm font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h6: ({ className, ...props }) => (
    <h6
      className={cn(
        "aui-md-h6 mt-3 mb-1 text-sm font-medium first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  p: ({ className, ...props }) => (
    <p
      className={cn(
        "aui-md-p my-3 leading-relaxed first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  a: ({ className, ...props }) => (
    <a
      className={cn(
        "aui-md-a text-primary hover:text-primary/80 underline underline-offset-2",
        className,
      )}
      {...props}
    />
  ),
  blockquote: ({ className, ...props }) => (
    <blockquote
      className={cn(
        "aui-md-blockquote border-muted-foreground/30 text-muted-foreground my-3 border-s-2 ps-4",
        className,
      )}
      {...props}
    />
  ),
  ul: ({ className, ...props }) => (
    <ul
      className={cn(
        "aui-md-ul marker:text-muted-foreground my-3 ms-5 list-disc [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  ol: ({ className, ...props }) => (
    <ol
      className={cn(
        "aui-md-ol marker:text-muted-foreground my-3 ms-5 list-decimal [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  hr: ({ className, ...props }) => (
    <hr
      className={cn("aui-md-hr border-muted-foreground/20 my-3", className)}
      {...props}
    />
  ),
  table: ({ className, ...props }) => (
    <table
      className={cn(
        "aui-md-table my-3 w-full border-separate border-spacing-0 overflow-y-auto",
        className,
      )}
      {...props}
    />
  ),
  th: ({ className, ...props }) => (
    <th
      className={cn(
        "aui-md-th bg-muted px-3 py-1.5 text-start font-medium first:rounded-ss-lg last:rounded-se-lg [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  td: ({ className, ...props }) => (
    <td
      className={cn(
        "aui-md-td border-muted-foreground/20 border-s border-b px-3 py-1.5 text-start last:border-e [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  tr: ({ className, ...props }) => (
    <tr
      className={cn(
        "aui-md-tr m-0 border-b p-0 first:border-t [&:last-child>td:first-child]:rounded-es-lg [&:last-child>td:last-child]:rounded-ee-lg",
        className,
      )}
      {...props}
    />
  ),
  li: ({ className, ...props }) => (
    <li className={cn("aui-md-li leading-relaxed", className)} {...props} />
  ),
  strong: ({ className, ...props }) => (
    <strong
      className={cn("aui-md-strong font-semibold", className)}
      {...props}
    />
  ),
  sup: ({ className, ...props }) => (
    <sup
      className={cn("aui-md-sup [&>a]:text-xs [&>a]:no-underline", className)}
      {...props}
    />
  ),
  pre: ({ className, ...props }) => (
    <pre
      className={cn(
        "aui-md-pre border-border/50 bg-muted/30 overflow-x-auto rounded-t-none rounded-b-xl border border-t-0 p-3.5 text-[13px] leading-relaxed",
        className,
      )}
      {...props}
    />
  ),
  code: function Code({ className, ...props }) {
    const isCodeBlock = useIsMarkdownCodeBlock();
    return (
      <code
        className={cn(
          !isCodeBlock &&
            "aui-md-inline-code bg-muted rounded-md px-1.5 py-0.5 font-mono text-[0.85em]",
          className,
        )}
        {...props}
      />
    );
  },
  CodeHeader,
  // Fenced code with a language renders as highlight.js tokens (src/codeHighlight.ts).
  SyntaxHighlighter,
};
