// Store writes are fire-and-forget; deleting a root must await them.

import { rmSync } from "node:fs";

// In-flight store calls per temp root.
const pendingByRoot = new Map<string, Set<Promise<unknown>>>();

/** `store`, with every promise-returning call recorded against `root`. */
export function trackWrites<S extends object>(root: string, store: S): S {
  const pending = pendingByRoot.get(root) ?? new Set();
  pendingByRoot.set(root, pending);
  return new Proxy(store, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out: unknown = value.apply(target, args);
        if (out instanceof Promise) {
          const done: Promise<unknown> = out.catch(() => {}).finally(() => pending.delete(done));
          pending.add(done);
        }
        return out;
      };
    },
  });
}

/** Delete `root` once its tracked store calls settle. */
export async function removeRoot(root: string): Promise<void> {
  const pending = pendingByRoot.get(root) ?? new Set();
  pendingByRoot.delete(root);
  // A settling write can start another; loop until none remain.
  do {
    await Promise.all(pending);
    await new Promise((resolve) => setImmediate(resolve));
  } while (pending.size > 0);
  rmSync(root, { recursive: true, force: true });
}
