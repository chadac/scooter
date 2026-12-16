/**
 * The OTel metrics sink, driven with an in-memory exporter and a fake usage reader.
 * Covers the run/token/cost metrics and their attributes, the no-op sink, and per-run
 * delta accounting over goose's cumulative per-session usage.
 */

import { describe, it, expect } from "vitest";
import {
  InMemoryMetricExporter,
  AggregationTemporality,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";

import { createMetrics, noopMetrics, type MetricsConfig } from "../../src/metrics/metrics.js";
import type { GooseUsageReader, SessionUsage } from "../../src/metrics/gooseUsage.js";
import type { TokenUsage } from "../../src/metrics/pricing.js";

/** A usage reader that returns scripted cumulative usage per session. */
function fakeUsageReader(bySession: Record<string, TokenUsage>): GooseUsageReader {
  return {
    async readSessionUsage(id) {
      return bySession[id];
    },
    async close() {},
  };
}

/** All metrics currently held by the in-memory exporter, flattened to {name, value, attrs} points. */
async function collect(reader: PeriodicExportingMetricReader, exporter: InMemoryMetricExporter) {
  await reader.collect();
  await reader.forceFlush();
  const out: Array<{ name: string; value: number; attrs: Record<string, unknown> }> = [];
  for (const rm of exporter.getMetrics()) {
    for (const sm of rm.scopeMetrics) {
      for (const m of sm.metrics) {
        for (const dp of m.dataPoints) {
          out.push({ name: m.descriptor.name, value: dp.value as number, attrs: dp.attributes });
        }
      }
    }
  }
  return out;
}

function setup(config: Partial<MetricsConfig> & Pick<MetricsConfig, "prices" | "usageReader">) {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({
    exporter,
    // The test collects manually.
    exportIntervalMillis: 60_000,
  });
  const sink = createMetrics({
    enabled: true,
    serviceName: "agent-host-test",
    readerForTest: reader,
    ...config,
  });
  return { sink, reader, exporter };
}

const PRICES = { "claude-opus": { inputPerMillion: 15, outputPerMillion: 75 } };

describe("metrics sink", () => {
  it("noopMetrics is safe to call and shuts down cleanly", async () => {
    const n = noopMetrics();
    n.runStarted({ conversationId: "c", model: "m" });
    n.runFinished({ conversationId: "c", model: "m", acpSessionId: "s", durationMs: 1, outcome: "ok" });
    n.setWorkspaceCounts({ running: 1, suspended: 2 });
    await expect(n.shutdown()).resolves.toBeUndefined();
  });

  it("createMetrics returns the no-op sink when disabled", async () => {
    const sink = createMetrics({ enabled: false, serviceName: "x", prices: {}, usageReader: undefined });
    sink.runFinished({ conversationId: "c", model: "m", acpSessionId: "s", durationMs: 5, outcome: "ok" });
    await sink.shutdown();
  });

  it("counts runs + records duration by model and outcome", async () => {
    const { sink, reader, exporter } = setup({ prices: PRICES, usageReader: undefined });
    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 1200, outcome: "ok" });
    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 800, outcome: "error" });

    const points = await collect(reader, exporter);
    const runs = points.filter((p) => p.name === "agent_runs_total");
    expect(runs.find((p) => p.attrs.outcome === "ok")?.value).toBe(1);
    expect(runs.find((p) => p.attrs.outcome === "error")?.value).toBe(1);
    expect(points.some((p) => p.name === "agent_run_duration_ms")).toBe(true);
    await sink.shutdown();
  });

  it("emits token + derived-cost metrics from goose usage", async () => {
    const reader0 = fakeUsageReader({ s1: { inputTokens: 1_000_000, outputTokens: 200_000 } });
    const { sink, reader, exporter } = setup({ prices: PRICES, usageReader: reader0 });

    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 100, outcome: "ok" });
    // runFinished kicks off an async usage read.
    await new Promise((r) => setTimeout(r, 20));

    const points = await collect(reader, exporter);
    const tokens = points.filter((p) => p.name === "agent_tokens_total");
    expect(tokens.find((p) => p.attrs.kind === "input")?.value).toBe(1_000_000);
    expect(tokens.find((p) => p.attrs.kind === "output")?.value).toBe(200_000);

    // 1M input at $15 plus 0.2M output at $75 is $30.
    const cost = points.find((p) => p.name === "agent_cost_usd_total");
    expect(cost?.value).toBeCloseTo(30, 6);
    expect(cost?.attrs.model).toBe("claude-opus");
    await sink.shutdown();
  });

  it("labels cost + token metrics with the owner's user id + email", async () => {
    const reader0 = fakeUsageReader({ s1: { inputTokens: 1_000_000, outputTokens: 200_000 } });
    const { sink, reader, exporter } = setup({ prices: PRICES, usageReader: reader0 });

    sink.runFinished({
      conversationId: "c1",
      model: "claude-opus",
      acpSessionId: "s1",
      durationMs: 100,
      outcome: "ok",
      ownerId: "alice",
      ownerEmail: "alice@x.io",
    });
    await new Promise((r) => setTimeout(r, 20));

    const points = await collect(reader, exporter);
    const cost = points.find((p) => p.name === "agent_cost_usd_total");
    expect(cost?.attrs.user_id).toBe("alice");
    expect(cost?.attrs.user_email).toBe("alice@x.io");
    const input = points.find((p) => p.name === "agent_tokens_total" && p.attrs.kind === "input");
    expect(input?.attrs.user_id).toBe("alice");
    expect(input?.attrs.user_email).toBe("alice@x.io");
    await sink.shutdown();
  });

  it("buckets an unowned run's cost under user_id=anonymous (empty email)", async () => {
    const reader0 = fakeUsageReader({ s1: { inputTokens: 1_000_000, outputTokens: 200_000 } });
    const { sink, reader, exporter } = setup({ prices: PRICES, usageReader: reader0 });

    // No ownerId or ownerEmail supplied.
    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 100, outcome: "ok" });
    await new Promise((r) => setTimeout(r, 20));

    const points = await collect(reader, exporter);
    const cost = points.find((p) => p.name === "agent_cost_usd_total");
    expect(cost?.attrs.user_id).toBe("anonymous");
    expect(cost?.attrs.user_email).toBe("");
    await sink.shutdown();
  });

  it("emits only the per-run DELTA for cumulative session usage", async () => {
    // Cumulative usage that grows between runs.
    const usage: Record<string, TokenUsage> = { s1: { inputTokens: 100, outputTokens: 0 } };
    const { sink, reader, exporter } = setup({
      prices: PRICES,
      usageReader: { async readSessionUsage(id) { return usage[id]; }, async close() {} },
    });

    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 1, outcome: "ok" });
    await new Promise((r) => setTimeout(r, 10));
    // The cumulative total grew to 250, so the second run's delta is 150.
    usage.s1 = { inputTokens: 250, outputTokens: 0 };
    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 1, outcome: "ok" });
    await new Promise((r) => setTimeout(r, 10));

    const points = await collect(reader, exporter);
    const inputTokens = points.find((p) => p.name === "agent_tokens_total" && p.attrs.kind === "input");
    // Cumulative temporality sums the two deltas.
    expect(inputTokens?.value).toBe(250);
    await sink.shutdown();
  });

  it("counts a rebuilt session's usage from zero when its row changes", async () => {
    const usage: Record<string, SessionUsage> = { s1: { row: 1, inputTokens: 300 } };
    const { sink, reader, exporter } = setup({
      prices: PRICES,
      usageReader: { async readSessionUsage(id) { return usage[id]; }, async close() {} },
    });

    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 1, outcome: "ok" });
    await new Promise((r) => setTimeout(r, 10));
    // Same id, new row: all 40 tokens are new.
    usage.s1 = { row: 2, inputTokens: 40 };
    sink.runFinished({ conversationId: "c1", model: "claude-opus", acpSessionId: "s1", durationMs: 1, outcome: "ok" });
    await new Promise((r) => setTimeout(r, 10));

    const points = await collect(reader, exporter);
    const inputTokens = points.find((p) => p.name === "agent_tokens_total" && p.attrs.kind === "input");
    expect(inputTokens?.value).toBe(340);
    await sink.shutdown();
  });

  it("reports workspace population as a gauge", async () => {
    const { sink, reader, exporter } = setup({ prices: {}, usageReader: undefined });
    sink.setWorkspaceCounts({ running: 3, suspended: 5 });

    const points = await collect(reader, exporter);
    const gauges = points.filter((p) => p.name === "agent_sandboxes");
    expect(gauges.find((p) => p.attrs.state === "running")?.value).toBe(3);
    expect(gauges.find((p) => p.attrs.state === "suspended")?.value).toBe(5);
    await sink.shutdown();
  });
});
