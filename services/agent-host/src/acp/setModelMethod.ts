// The pinned SDK sends setSessionModel as `session/set_mode`.

/** Send a model switch as `session/set_model`. */
export function fixSetModelMethod<S extends { readable: ReadableStream<unknown>; writable: WritableStream<unknown> }>(
  stream: S,
): S {
  const transform = new TransformStream<unknown, unknown>({
    transform(msg, controller) {
      const m = msg as { method?: unknown; params?: { modelId?: unknown } } | null;
      // A real mode switch carries modeId, not modelId.
      if (m?.method === "session/set_mode" && typeof m.params?.modelId === "string") {
        controller.enqueue({ ...m, method: "session/set_model" });
        return;
      }
      controller.enqueue(msg);
    },
  });
  void transform.readable.pipeTo(stream.writable).catch(() => {});
  return { ...stream, writable: transform.writable };
}
