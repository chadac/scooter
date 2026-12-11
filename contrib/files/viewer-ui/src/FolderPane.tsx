import { useEffect, useState } from "react";
import clsx from "clsx";
import { Download, File as FileIcon, Folder, Loader2 } from "lucide-react";
import { downloadRefusal, downloadUrl, type Entry } from "./api";
import { navigate } from "./nav";

/** A plain download link: the browser saves it, the page stays. */
export function DownloadLink({ path, label = "Download" }: { path: string; label?: string }) {
  return (
    <a className="btn-ghost" href={downloadUrl(path)} download title={`Download ${path.split("/").pop()}`}>
      <Download className="size-3.5" />
      <span className="max-md:sr-only">{label}</span>
    </a>
  );
}

/** Checks the zip caps first, so a refusal shows here rather than as a broken download. */
export function DownloadZip({ path }: { path: string }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  useEffect(() => setRefused(""), [path]);
  const start = async () => {
    setBusy(true);
    setRefused("");
    try {
      const why = await downloadRefusal(path);
      if (why) setRefused(why);
      else location.assign(downloadUrl(path));
    } catch (e) {
      setRefused(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="flex min-w-0 items-center gap-2">
      {refused && (
        <span role="alert" className="truncate font-sans text-xs text-destructive" title={refused}>
          {refused}
        </span>
      )}
      <button
        className="btn-ghost shrink-0"
        onClick={start}
        disabled={busy}
        title={`Download ${path.split("/").pop()} as a .zip`}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
        <span className="max-md:sr-only">Download as .zip</span>
      </button>
    </span>
  );
}

/** A folder opened by its address: its entries, one click from each. */
export function FolderPane({ path, entries }: { path: string; entries: Entry[] }) {
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3 font-sans text-sm md:p-6">
      {entries.length === 0 && <p className="text-muted-foreground">This folder is empty.</p>}
      <ul className="max-w-3xl divide-y divide-border rounded-md border border-border">
        {entries.map((e) => (
          <li key={e.name}>
            <button
              className={clsx("flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-accent/60", e.skip && "opacity-50")}
              title={e.skip ? "Left out of the folder's zip" : undefined}
              onClick={() => navigate(path ? `${path}/${e.name}` : e.name)}
            >
              {e.kind === "dir" ? (
                <Folder className="size-4 shrink-0 text-brand" />
              ) : (
                <FileIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{e.name}</span>
              {e.kind === "file" && <span className="ml-auto shrink-0 text-xs text-muted-foreground">{size(e.size)}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}
