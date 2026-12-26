/**
 * Primer's Box: a bordered card whose rows divide with hairlines, as GitHub lists issues,
 * settings and notifications. Box holds BoxHeader and BoxRow children.
 */
import * as React from "react";

import { cn } from "@/lib/utils";

function Box({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="box" className={cn("overflow-hidden rounded-md border bg-card text-card-foreground", className)} {...props} />;
}

/** The box's title row: a muted band with a semibold label and optional trailing actions. */
function BoxHeader({ className, title, children, ...props }: React.HTMLAttributes<HTMLDivElement> & { title?: React.ReactNode }) {
  return (
    <div data-slot="box-header" className={cn("flex items-center gap-3 border-b bg-muted px-4 py-2.5 text-sm", className)} {...props}>
      {title !== undefined && <h3 className="min-w-0 flex-1 truncate font-semibold">{title}</h3>}
      {children}
    </div>
  );
}

/** One row; rows after the first draw a top hairline. `interactive` adds the hover fill. */
function BoxRow({ className, interactive, ...props }: React.HTMLAttributes<HTMLDivElement> & { interactive?: boolean }) {
  return (
    <div
      data-slot="box-row"
      className={cn("flex items-start gap-3 px-4 py-3 text-sm [&+&]:border-t", interactive && "hover:bg-accent/40", className)}
      {...props}
    />
  );
}

/** A section heading above a Box, as GitHub's settings pages title each box. */
function BoxTitle({ className, children, description, ...props }: React.HTMLAttributes<HTMLDivElement> & { description?: React.ReactNode }) {
  return (
    <div data-slot="box-title" className={cn("mb-3 border-b pb-2", className)} {...props}>
      <h2 className="text-xl font-normal">{children}</h2>
      {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
    </div>
  );
}

export { Box, BoxHeader, BoxRow, BoxTitle };
