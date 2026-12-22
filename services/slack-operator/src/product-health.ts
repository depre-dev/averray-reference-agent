// Product-health heartbeat — the first "watch the live PRODUCT, not the dev board" probe.
//
// A SERVER-SIDE routine (no tab open) that probes the LIVE product — is the
// Averray API up, is the chain advancing, is the signer solvent — and, on a RED
// probe, fires the SAME off-device alert bridge (D4) the dev board uses. It
// reuses the D3/D4 plane: pure `evaluateProductHealth` + effect-injected
// `runProductHealthOnce`, so detection + alerting unit-test with no fs/network.
//
// Two data sources, deliberately:
//  • API + chain height come from the product's OWN `GET /health` payload — the
//    product self-reports block height + blockchain capability + signer status
//    there, so the monitor always watches the EXACT chain the product runs on
//    (it reads `auth.chainId`), with no separate endpoint that can drift to the
//    wrong network. A frozen chain still reports its last block, so a block-advance
//    tracker turns a static height into a halt signal.
//  • Signer gas comes from direct eth-RPC (`eth_getBalance`). Payout liquidity
//    comes from `/health.rewardBank.liquid`, the authoritative
//    AgentAccountCore.positions[signer][USDC].liquid position. Raw JSON-RPC uses
//    the injected `fetch` (no viem dependency).
//
// TRUTH-BOUNDARY (the whole point): an UNCONFIGURED or unreadable probe reports
// `degraded`, never a fake green; a probe the product self-reports as failing (or a
// balance below its floor) reports `red`. Only `red` fires an alert. A dependency
// hiccup (our RPC, the /health fetch) → `degraded`, never a product-down page. A
// chain HALT is network-conditional: a testnet freeze is `degraded` (no page — a
// known reset happens), a mainnet halt is `red` (settlement down = page).

import type { AlertPayload } from "./alert-bridge.js";
import type { ArrivalAlertsBoardStatus } from "./arrival-alerts.js";

// ── Probe result model ──────────────────────────────────────────────

import { decideDiskHeadroom, readDiskUsage } from "./disk-headroom.js";
import { decideExternalFunnel, probeExternalFunnel, type BucketSummary, type FunnelBucket } from "./external-funnel.js";
import { h160ToSs58 } from "./hub-address.js";
import { ESCROW_V2_SELECTORS } from "./escrow-selectors.js";
import { readGasSpend } from "./gas-spend-read.js";
import { readJobLifecycle } from "./job-lifecycle-read.js";
import { summarizeLifecycle, type LifecycleSummary } from "./job-lifecycle.js";
import { bucketPayoutsByHour, isHistogramUnavailable, type PayoutHistogram } from "./payout-histogram.js";
import {
  crossCheckEndpointConflict,
  endpointHost,
  notIndependentView,
  pinnedCompareRange,
  type CrossCheckView,
} from "./payout-crosscheck.js";
import { burnBasisLabel, isBurnUnmeasurable, type MeasuredBurn } from "./gas-burn-rate.js";
import { readBankFeed } from "./bank-feed-fetch.js";
import type { ArrivalsBlock } from "./arrivals-feed.js";
import type { DepositPoolBlock } from "./deposit-pool-feed.js";
import {
  collectCredentialExpiries,
  credentialExpiryProbe,
  describeSignerCredentials,
  mergeCredentialReadings,
  tlsCertReader,
  type CertReader,
} from "./credential-expiry.js";
import {
  createReceiptProbeCache,
  receiptApiBase,
  receiptProbeDetail,
  runReceiptSignatureProbe,
  type ReceiptProbeCache,
} from "./receipt-signature-probe.js";
import { bankFeedIsDisabled } from "./bank-feed.js";
import { bankLaneView, BANK_FEED_DISABLED, type BankLaneView } from "./bank-lane.js";
import { bankMovesAlertLines, type BankMovesReading } from "./bank-moves-feed.js";
import { githubAuthorSurface, type GithubAuthorsSurface } from "./github-authors.js";
import { createCrossCheckCache, type CrossCheckCache } from "./payout-crosscheck-cache.js";
import {
  createGasSpendCache,
  type GasDisabled,
  type GasInProgress,
  type GasSpendCache,
  type GasSpendSnapshot,
  type GasUnreadable,
} from "./gas-spend-cache.js";
import {
  alertProvenance,
  decideDepositPoolAlerts,
  decideMoneyAlert,
  initialDepositPoolAlertState,
  type DepositPoolAlertDecision,
  type DepositPoolAlertState,
} from "./money-alert.js";
import { decideSelfFreshness, fetchSelfCompare } from "./self-freshness.js";
import type { SelfFreshness } from "./self-freshness.js";
import {
  classifyTransportFailure,
  describeFeedError,
  describeTransportFailure,
  trackTransportFailure,
  transportFailureIsPageWorthy,
  DEFAULT_TRANSPORT_FAIL_THRESHOLD,
  type TransportFailure,
  type TransportFailureRun,
} from "./probe-transport.js";
import { fetchWithTimeout, orderedRpcEndpoints, readChainWithFailover } from "./rpc-endpoints.js";
import {
  PROBE_DEADLINE_MS,
  runWithDeadline,
  type ProbeLog,
  type ProbePending,
} from "./product-health-tick.js";
import { isAwaitingProbe } from "@avg/schemas";

export type ProbeStatus = "ok" | "degraded" | "red";

/**
 * Did the probe actually OBSERVE its subject?
 *
 * This is a second axis, deliberately separate from `status`. `status` says how
 * bad it is; `reading` says whether we saw anything at all. Conflating them is
 * what produced "Product API is red — fetch failed" during the 2026-08-06 DNS
 * incident: the probe could not resolve the host from inside its own container
 * and reported that as a verdict on the product, which was serving 200s
 * throughout.
 *
 * `"unknown"` means the probe has NO reading of its subject. It is never
 * evidence that the subject is degraded, and readers must render it grey.
 *
 * `status` is still populated alongside it — `degraded` while we hold, `red`
 * once the fault has persisted long enough to page — so a reader that predates
 * this field lands on amber-and-quiet rather than on a fake green.
 */
export type ProbeReading = "observed" | "unknown";

export interface ProbeResult {
  /** Stable probe id, e.g. "product_api" | "chain_height" | "signer_liquidity". */
  name: string;
  status: ProbeStatus;
  detail: string;
  /** Explicit readings take precedence over legacy awaiting-data prose. */
  reading?: ProbeReading;
}

/** The probe took no reading of its subject — grey, and never a claim about it. */
export function isUnknownReading(probe: { reading?: ProbeReading }): boolean {
  return probe.reading === "unknown";
}

export type ProductHealthStatus = "healthy" | "degraded" | "red";

export interface ProductHealthEvaluation {
  status: ProductHealthStatus;
  probes: ProbeResult[];
  /** The red probes (drive the alert). */
  redProbes: ProbeResult[];
}

/** Pure: overall = worst probe. red > degraded > ok. Only red drives an alert. */
export function evaluateProductHealth(probes: ProbeResult[]): ProductHealthEvaluation {
  const redProbes = probes.filter((p) => p.status === "red");
  const status: ProductHealthStatus =
    redProbes.length > 0 ? "red" : probes.some((p) => p.status === "degraded") ? "degraded" : "healthy";
  return { status, probes, redProbes };
}

/** Stable key for the current red set (order-independent) — used for alert de-dup. */
export function redProbeKey(evaluation: ProductHealthEvaluation): string {
  return evaluation.redProbes.map((p) => p.name).sort().join(",");
}

// ── Rolling history (feeds the board's per-probe uptime sparkline) ──

export interface ProductHealthSnapshot {
  /** Epoch ms of the check. */
  at: number;
  status: ProductHealthStatus;
  probes: ProbeResult[];
  /** GET /health round-trip latency (ms) for this check — Trends latency series. */
  latencyMs?: number | null;
  /** Reward-bank USDC at this check — Trends balance series + payout runway.
   *  The field name is retained for stored-history compatibility; the value is
   *  AgentAccountCore.positions[signer][USDC].liquid, never wallet USDC. */
  signerUsdc?: number | null;
  /** Signer native-gas balance at this check — gas runway (matters on mainnet). */
  signerGas?: number | null;
}

/** Append a snapshot to a bounded rolling history (oldest→newest). Pure. */
export function appendHistory(
  history: ReadonlyArray<ProductHealthSnapshot>,
  snapshot: ProductHealthSnapshot,
  maxLen: number,
): ProductHealthSnapshot[] {
  const next = [...history, snapshot];
  return maxLen > 0 && next.length > maxLen ? next.slice(next.length - maxLen) : next;
}

/** The last `bins` statuses for one probe (oldest→newest), for a sparkline. Pure. */
export function probeSparkline(
  history: ReadonlyArray<ProductHealthSnapshot>,
  probeName: string,
  bins: number,
): ProbeStatus[] {
  const series: ProbeStatus[] = [];
  for (const snap of history) {
    const hit = snap.probes.find((p) => p.name === probeName);
    if (hit) series.push(hit.status);
  }
  return bins > 0 && series.length > bins ? series.slice(series.length - bins) : series;
}

// ── History-derived Ops blocks (Trends + Incidents) ──

/** A degraded probe whose detail is really "upstream data not wired yet".
 *  Excluded from incidents so a forward-compat gap never masquerades as a live
 *  degradation. The classifier lives in @avg/schemas because the BOARD applies
 *  the same rule — it used to be copied here under a comment reading "mirrors
 *  the frontend's awaiting regex", which is a drift bug with a countdown on it. */
function isAwaitingDetail(probe: ProbeResult): boolean {
  return isAwaitingProbe(probe);
}

export interface ProductHealthIncident {
  id: string;
  probe: string;
  /** Severity of the latest bad sample. The board paints this, so a check that
   *  has fallen back to amber must not keep glowing red. */
  severity: "degraded" | "red";
  /** Worst severity seen for this episode. Kept after the red sample leaves
   *  the ring, which is only about five hours long. */
  peakSeverity?: "degraded" | "red";
  /** Epoch ms of the first check in the run. */
  startedAt: number;
  /** Epoch ms of recovery; null → still ongoing. */
  endedAt?: number | null;
  /** The probe's detail at the tail of the run — the incident description. */
  note?: string;
  /** A duplicate row dropped by the one-time dedupe. Not an incident. */
  suppressed?: boolean;
}

export interface ProductHealthHistoryBlock {
  /** Share of determinate trailing-24h product_api checks that were reachable
   *  and healthy, 0..100. Unknown monitor samples are excluded; null means the
   *  window contains no determinate product-availability evidence. */
  uptimePct24h: number | null;
  /** Determinate samples behind that percentage. */
  uptimeSamples: number;
  /** Elapsed time those samples actually span; null = none in-window. A
   *  percentage without this is a claim about a window it may not cover. */
  uptimeSpanMs: number | null;
  /** The window the percentage claims — so a reader can compare the two. */
  uptimeWindowMs: number;
  /** Per-check product_api availability (oldest→newest), bounded to `maxSeries`.
   *  Missing/unknown product_api evidence is degraded/grey, never fake-green. */
  uptimeSeries: ProbeStatus[];
  /** Epoch ms of each sample in the series above, same index, same length.
   *  Without it every series is a bare array of numbers that cannot be labelled
   *  with WHEN — and a reader that needs "was 2.31 at 09:15Z" has to invent the
   *  clock time. Emit it rather than let anyone guess. */
  seriesAt: number[];
  latencySeriesMs: (number | null)[];
  balanceSeries: (number | null)[];
  incidents: ProductHealthIncident[];
}

/** Product reachability is deliberately independent from the overall monitor
 * status. RPC, GitHub, or balance-reader failures can degrade the monitor while
 * the product's own /health endpoint remains available.
 *
 * A sample with no READING is indeterminate whatever its status — "we could not
 * reach the host from this container" is not a downtime sample, and counting it
 * as one would put our own DNS outage in the product's uptime figure. */
function productAvailabilityTone(snapshot: ProductHealthSnapshot): ProbeStatus {
  const probe = snapshot.probes.find((p) => p.name === "product_api");
  if (!probe || isUnknownReading(probe)) return "degraded";
  return probe.status === "ok" || probe.status === "red" ? probe.status : "degraded";
}

/**
 * Derive the Ops Trends + Incidents block from the rolling history. Pure — the
 * caller passes `nowMs`. The series are newest-anchored to `maxSeries` bins; the
 * uptime% is over determinate product_api checks in the trailing
 * `uptimeWindowMs`. A degraded/missing product_api sample is unknown and is
 * excluded from the percentage rather than being counted as either up or down.
 */
export function deriveProductHealthHistory(
  history: ReadonlyArray<ProductHealthSnapshot>,
  nowMs: number,
  opts: { maxSeries?: number; uptimeWindowMs?: number } = {},
): ProductHealthHistoryBlock {
  const maxSeries = opts.maxSeries ?? 48;
  const uptimeWindowMs = opts.uptimeWindowMs ?? 24 * 60 * 60 * 1000;
  const series =
    maxSeries > 0 && history.length > maxSeries ? history.slice(history.length - maxSeries) : history;

  const windowStart = nowMs - uptimeWindowMs;
  const inWindow = history.filter((s) => s.at >= windowStart);
  const availability = inWindow
    .map(productAvailabilityTone)
    .filter((status): status is "ok" | "red" => status === "ok" || status === "red");
  const uptimePct24h =
    availability.length > 0
      ? Math.round((availability.filter((status) => status === "ok").length / availability.length) * 1000) / 10
      : null;

  // HOW MUCH of the window those samples actually cover.
  //
  // This buffer is in memory, so a deploy empties it — and a minute later the
  // percentage above is a confident "100.0" computed from one check, which the
  // board rendered as "uptime 24h". Nobody lied about the value; the SPAN was
  // wrong. Same shape as sizing a block lookback at 6s/block on a 2.11s chain,
  // and worse in one way: the figure is most reassuring exactly when it is
  // least earned — right after a deploy, when something is most likely broken.
  //
  // So the span travels with the number and the reader labels it honestly.
  // A single sample spans zero: a point covers no interval, and rounding that
  // up to "24h" is the bug again.
  const uptimeSpanMs =
    inWindow.length > 0
      ? Math.max(0, (inWindow[inWindow.length - 1]?.at ?? 0) - (inWindow[0]?.at ?? 0))
      : null;

  return {
    uptimePct24h,
    /** Determinate samples behind the percentage (degraded/unknown excluded). */
    uptimeSamples: availability.length,
    /** Elapsed time the samples span. Null = nothing observed in-window. */
    uptimeSpanMs,
    /** The window the percentage CLAIMS to cover, so the two can be compared. */
    uptimeWindowMs,
    uptimeSeries: series.map(productAvailabilityTone),
    seriesAt: series.map((s) => s.at),
    latencySeriesMs: series.map((s) => s.latencyMs ?? null),
    balanceSeries: series.map((s) => s.signerUsdc ?? null),
    incidents: deriveIncidents(history),
  };
}

const PRODUCT_API_DEPENDENT_PROBES = new Set([
  "chain_height",
  "capabilities",
  "api_latency",
  "money_path",
]);

/** These probe failures carry no evidence beyond an unreadable product /health.
 * Keep the product_api incident as the root instead of multiplying one outage
 * into four nominal incidents. Independent probe failures remain visible. */
function isProductApiDependentFailure(
  snapshot: ProductHealthSnapshot,
  probe: ProbeResult | undefined,
): boolean {
  if (!probe || !PRODUCT_API_DEPENDENT_PROBES.has(probe.name)) return false;
  const productApi = snapshot.probes.find((candidate) => candidate.name === "product_api");
  if (!productApi || productApi.status === "ok") return false;
  // `reading` is the structural test and is preferred. The prose match stays
  // for snapshots persisted before the field existed — history on disk outlives
  // the code that wrote it, and dropping the fallback would silently reclassify
  // every incident already in the log.
  if (isUnknownReading(probe)) return true;
  return /product \/health not readable|no response after/i.test(probe.detail);
}

/** Contiguous degraded/red runs per probe → incident episodes (newest-first,
 *  capped). Awaiting-data degradations are excluded — a forward-compat gap is
 *  not an incident. Failures derived solely from an unreadable product_api are
 *  folded into that root incident. An unrecovered run stays open
 *  (`endedAt: null`). */
function deriveIncidents(history: ReadonlyArray<ProductHealthSnapshot>): ProductHealthIncident[] {
  const names: string[] = [];
  for (const snap of history) {
    for (const p of snap.probes) if (!names.includes(p.name)) names.push(p.name);
  }
  const incidents: ProductHealthIncident[] = [];
  for (const name of names) {
    let startedAt: number | null = null;
    let severity: "degraded" | "red" = "degraded";
    let peakSeverity: "degraded" | "red" = "degraded";
    let note = "";
    const push = (endedAt: number | null) => {
      incidents.push({
        id: `${name}-${startedAt}`,
        probe: name,
        severity,
        peakSeverity,
        startedAt: startedAt!,
        endedAt,
        note,
      });
      startedAt = null;
    };
    for (const snap of history) {
      const probe = snap.probes.find((p) => p.name === name);
      // Do not treat root-cause suppression as recovery for a pre-existing
      // independent incident; wait for an observable sample to close it.
      if (isProductApiDependentFailure(snap, probe)) continue;
      const bad =
        !!probe &&
        (probe.status === "red" ||
          (probe.status === "degraded" && !isAwaitingDetail(probe)));
      if (bad) {
        const sampleSeverity = probe!.status === "red" ? "red" : "degraded";
        if (startedAt === null) {
          startedAt = snap.at;
          peakSeverity = sampleSeverity;
        } else if (sampleSeverity === "red") {
          peakSeverity = "red";
        }
        // Current reading, not the worst sample still sitting in the ring.
        severity = sampleSeverity;
        note = probe!.detail;
      } else if (startedAt !== null) {
        push(snap.at);
      }
    }
    if (startedAt !== null) push(null);
  }
  return incidents.sort((a, b) => b.startedAt - a.startedAt).slice(0, 12);
}

// ── Liquidity runway (projects time-to-floor from the balance series) ──

/** Per-pool balance accessor into a history entry — only live payout/gas pools
 *  carry a stored series; other treasury pools are forward-compat. */
const RUNWAY_SERIES: Record<string, (s: ProductHealthSnapshot) => number | null | undefined> = {
  signer_gas: (s) => s.signerGas,
  reward_bank: (s) => s.signerUsdc,
};

export interface LiquidityRunwayPool {
  key: string;
  label: string;
  unit: string;
  current: number;
  floor: number;
  /** Depletion rate in units/hour; null = flat, refilling, or not estimable. */
  burnPerHour: number | null;
  /** Projected hours until the balance hits the floor; null = stable / refilling
   *  / awaiting samples; 0 = already at or below the floor. */
  hoursToFloor: number | null;
  /** Did we have enough data to project? false = awaiting samples (not "stable"). */
  estimable: boolean;
  /**
   * WHERE the rate came from, because the two are not equally trustworthy.
   *
   * `measured-spend` is consumption read from receipts — a top-up cannot cancel
   * it and a restart cannot forget it. `balance-slope` is a regression over
   * balance samples, which a deposit inside the window turns into "refilling"
   * and which resets whenever the monitor restarts.
   *
   * Rendered, not merely carried: a reader is entitled to know whether a
   * countdown was measured or inferred.
   */
  basis: "measured-spend" | "balance-slope";
  /** Hours the rate was measured over, when it was measured. */
  basisWindowHours?: number;
  status: ProbeStatus;
}

export interface LiquidityRunway {
  pools: LiquidityRunwayPool[];
  /** Honest one-line summary of the nearest pool — feeds SolvencySnapshot.runwayNote. */
  note: string | null;
}

export interface LiquidityRunwayOptions {
  /**
   * Consumption actually observed, per pool key — preferred over the balance
   * slope wherever it is available.
   *
   * The slope is a fallback, not a peer. It reads a TOP-UP as refilling and so
   * makes the burn vanish exactly when the operator is most engaged with the
   * pool; see gas-burn-rate.ts. Anything here has already refused itself if it
   * might understate spend.
   */
  measuredBurn?: Readonly<Record<string, MeasuredBurn>>;
  /** Trailing window the burn rate is fit over (default 6h). */
  windowMs?: number;
  /** Minimum non-null samples needed to project (default 3). */
  minSamples?: number;
  /** Minimum elapsed span across those samples (default 15m) — rejects a burst. */
  minSpanMs?: number;
  /** A projection beyond this is treated as "stable" — rejects noise (default 240h). */
  stableCapHours?: number;
  /** hoursToFloor ≤ this ⇒ degraded (default 24h). */
  warnHours?: number;
  /** hoursToFloor ≤ this ⇒ red (default 6h). */
  redHours?: number;
}

/** Least-squares slope of value-vs-time (units per ms); null if undetermined. */
function seriesSlopePerMs(samples: ReadonlyArray<{ t: number; v: number }>): number | null {
  const n = samples.length;
  if (n < 2) return null;
  let sumT = 0;
  let sumV = 0;
  for (const s of samples) {
    sumT += s.t;
    sumV += s.v;
  }
  const meanT = sumT / n;
  const meanV = sumV / n;
  let num = 0;
  let den = 0;
  for (const s of samples) {
    const dt = s.t - meanT;
    num += dt * (s.v - meanV);
    den += dt * dt;
  }
  return den === 0 ? null : num / den;
}

function formatRunwayHours(hours: number): string {
  if (hours <= 0) return "at floor";
  if (hours < 1) return `~${Math.max(1, Math.round(hours * 60))}m to floor`;
  if (hours < 48) return `~${Math.round(hours)}h to floor`;
  return `~${Math.round(hours / 24)}d to floor`;
}

/**
 * Project liquidity runway for each floored signer pool from its balance series.
 * Pure — the caller passes `nowMs`. Honest by construction: too few samples / too
 * short a span read as "awaiting"; a flat or refilling trend, or a projection past
 * `stableCapHours`, reads as "stable" — never a fabricated countdown off sensor
 * noise. Only floored, live signer pools (with a stored series) get a runway;
 * informational + forward-compat treasury pools are skipped.
 */
export function deriveLiquidityRunway(
  history: ReadonlyArray<ProductHealthSnapshot>,
  pools: ReadonlyArray<SolvencyPoolData>,
  nowMs: number,
  opts: LiquidityRunwayOptions = {},
): LiquidityRunway {
  const windowMs = opts.windowMs ?? 6 * 60 * 60 * 1000;
  const minSamples = opts.minSamples ?? 3;
  const minSpanMs = opts.minSpanMs ?? 15 * 60 * 1000;
  const stableCapHours = opts.stableCapHours ?? 240;
  const warnHours = opts.warnHours ?? 24;
  const redHours = opts.redHours ?? 6;
  const windowStart = nowMs - windowMs;

  const out: LiquidityRunwayPool[] = [];
  for (const pool of pools) {
    const accessor = RUNWAY_SERIES[pool.key];
    if (!accessor || pool.informational || pool.amount == null || pool.floor == null || pool.floor <= 0) {
      continue;
    }
    const current = pool.amount;
    const floor = pool.floor;
    // Consumption beats inference. When a measured rate exists for this pool we
    // use it and skip the sample machinery entirely — the minimum-samples and
    // minimum-span guards exist to stop the SLOPE lying, and a rate read from
    // receipts is not subject to either failure.
    const measured = opts.measuredBurn?.[pool.key];
    const mk = (
      extra: Pick<LiquidityRunwayPool, "burnPerHour" | "hoursToFloor" | "estimable" | "status">,
      basis: LiquidityRunwayPool["basis"] = measured ? "measured-spend" : "balance-slope",
    ): LiquidityRunwayPool => ({
      key: pool.key, label: pool.label, unit: pool.unit, current, floor, basis,
      ...(basis === "measured-spend" && measured ? { basisWindowHours: measured.windowHours } : {}),
      ...extra,
    });

    // Already at/below floor — the balance probe owns the red; runway is 0.
    if (current <= floor) {
      out.push(mk({ burnPerHour: null, hoursToFloor: 0, estimable: true, status: "red" }));
      continue;
    }
    if (measured) {
      const burnPerHour = measured.perHour;
      if (burnPerHour <= 0) {
        // A real zero: nothing was spent in the window. Distinct from the
        // slope's "refilling", which is what a deposit looks like.
        out.push(mk({ burnPerHour, hoursToFloor: null, estimable: true, status: "ok" }));
        continue;
      }
      const hoursToFloor = (current - floor) / burnPerHour;
      if (hoursToFloor > stableCapHours) {
        out.push(mk({ burnPerHour, hoursToFloor: null, estimable: true, status: "ok" }));
        continue;
      }
      const status: ProbeStatus = hoursToFloor <= redHours ? "red" : hoursToFloor <= warnHours ? "degraded" : "ok";
      out.push(mk({ burnPerHour, hoursToFloor, estimable: true, status }));
      continue;
    }

    const samples: { t: number; v: number }[] = [];
    for (const snap of history) {
      if (snap.at < windowStart) continue;
      const v = accessor(snap);
      if (typeof v === "number" && Number.isFinite(v)) samples.push({ t: snap.at, v });
    }
    const spanMs = samples.length ? samples[samples.length - 1].t - samples[0].t : 0;
    if (samples.length < minSamples || spanMs < minSpanMs) {
      out.push(mk({ burnPerHour: null, hoursToFloor: null, estimable: false, status: "ok" }));
      continue;
    }
    const slope = seriesSlopePerMs(samples);
    const burnPerHour = slope == null ? null : -slope * 3_600_000; // +ve = depleting
    if (burnPerHour == null || burnPerHour <= 0) {
      out.push(mk({ burnPerHour, hoursToFloor: null, estimable: true, status: "ok" })); // stable / refilling
      continue;
    }
    const hoursToFloor = (current - floor) / burnPerHour;
    if (hoursToFloor > stableCapHours) {
      out.push(mk({ burnPerHour, hoursToFloor: null, estimable: true, status: "ok" })); // effectively stable
      continue;
    }
    const status: ProbeStatus = hoursToFloor <= redHours ? "red" : hoursToFloor <= warnHours ? "degraded" : "ok";
    out.push(mk({ burnPerHour, hoursToFloor, estimable: true, status }));
  }

  return { pools: out, note: summariseRunway(out) };
}

/** The honest one-liner: the nearest depleting pool, else stable, else awaiting. */
function summariseRunway(pools: ReadonlyArray<LiquidityRunwayPool>): string | null {
  const trending = pools
    .filter((p) => p.hoursToFloor != null)
    .sort((a, b) => (a.hoursToFloor as number) - (b.hoursToFloor as number));
  if (trending.length) {
    const p = trending[0];
    // The qualifier is the honesty. "~5d to floor" invites a long-run reading
    // of a short-run number; "~5d at the last 24h of measured burn" is the same
    // number with its scope attached, and lets the reader judge whether the
    // last day was typical. The board cannot know that; the operator can.
    // Only a PROJECTION carries a basis. At or below the floor there is no rate
    // and nothing was inferred — the balance simply is what it is — so a
    // qualifier there would be noise attached to a fact.
    const basis =
      p.burnPerHour == null
        ? ""
        : p.basis === "measured-spend" && p.basisWindowHours != null
          ? ` ${burnBasisLabel({ perHour: p.burnPerHour, windowHours: p.basisWindowHours })}`
          : " from the balance trend";
    return `${p.label} ${formatRunwayHours(p.hoursToFloor as number)}${basis}`;
  }
  // Enough data but no downward trend → a real, honest "stable". No estimable
  // pool at all → null (awaiting) so the board shows its awaiting-data line.
  return pools.some((p) => p.estimable) ? "stable — no depletion trend" : null;
}

// ── Pre-floor runway alert (edge-triggered; mirrors decideProductHealthAlert) ──

export interface RunwayAlertState {
  /** The danger-set key at the previous alert ("" when last clear). */
  lastDangerKey: string;
  lastAlertAtMs: number;
}

export function initialRunwayAlertState(): RunwayAlertState {
  return { lastDangerKey: "", lastAlertAtMs: 0 };
}

/** The danger set: floored pools projected into the warn/page band, keyed by
 *  pool:status so a worsening (degraded→red) counts as a new edge. Empty = safe. */
function runwayDangerKey(runway: LiquidityRunway): string {
  return runway.pools
    .filter((p) => p.status === "red" || p.status === "degraded")
    .map((p) => `${p.key}:${p.status}`)
    .sort()
    .join(",");
}

/**
 * Fire a pre-floor alert on the rising edge into the danger band (or a worsening
 * within it), then re-fire only after the cooldown while it persists — so the
 * operator hears about a projected floor BEFORE it halts settlement, without a
 * page every poll. Clears (no alert) once every pool is out of the band.
 */
export function decideRunwayAlert(input: {
  runway: LiquidityRunway;
  state: RunwayAlertState;
  nowMs: number;
  cooldownMs: number;
}): { alert: boolean; state: RunwayAlertState } {
  const key = runwayDangerKey(input.runway);
  if (key === "") {
    return { alert: false, state: { lastDangerKey: "", lastAlertAtMs: input.state.lastAlertAtMs } };
  }
  const changed = key !== input.state.lastDangerKey;
  const cooldownElapsed =
    input.cooldownMs > 0 && input.nowMs - input.state.lastAlertAtMs >= input.cooldownMs;
  if (changed || cooldownElapsed) {
    return { alert: true, state: { lastDangerKey: key, lastAlertAtMs: input.nowMs } };
  }
  return { alert: false, state: { ...input.state, lastDangerKey: key } };
}

/** Build the D4 alert payload for the pools in the danger band (nearest-first). */
export function buildRunwayAlertPayload(runway: LiquidityRunway, boardUrl: string): AlertPayload {
  const danger = runway.pools
    .filter((p) => p.status === "red" || p.status === "degraded")
    .sort((a, b) => (a.hoursToFloor ?? 0) - (b.hoursToFloor ?? 0));
  const items = danger.map((p) => ({
    id: `runway-${p.key}`,
    title: `${p.label} — ${formatRunwayHours(p.hoursToFloor ?? 0)}`,
  }));
  const lead = danger.length ? `${danger[0].label} ${formatRunwayHours(danger[0].hoursToFloor ?? 0)}` : "";
  return {
    count: danger.length,
    items,
    boardUrl,
    text: `Liquidity runway — ${lead}. Top up before settlement halts (operator action).`,
  };
}

// ── Config (env-driven; balances stay degraded until their RPC/USDC keys are set) ──

export interface ProductHealthConfig {
  apiBaseUrl?: string;
  apiHealthPath: string;
  /** Direct eth-RPC for the signer-balance probe (PRODUCT_HEALTH_RPC_URL, else the
   *  per-network default). Chain HEIGHT no longer needs it — that reads /health. */
  rpcUrl?: string;
  /** PRODUCT_HEALTH_RPC_BACKUPS, in order, after the primary. */
  rpcBackups?: string[];
  /** Primary then backups, deduped. Chain reads walk this list and name the host that answered. */
  rpcEndpoints?: string[];
  /** chain_height freshness window (seconds): block height static for longer than
   *  this ⇒ "not advancing". 0 disables. Env: PRODUCT_HEALTH_CHAIN_MAX_STALE_SECONDS. */
  chainMaxStaleSeconds: number;
  /** Halt severity: "auto" (mainnet chainId → red, testnet → degraded) | "red" |
   *  "degraded". Env: PRODUCT_HEALTH_HALT_SEVERITY. */
  haltSeverity: string;
  /** Consecutive cycles the /health transport must fail before product_api reds.
   *  A one-off DNS blip is not an outage; five minutes of one needs a human.
   *  Env: PRODUCT_HEALTH_TRANSPORT_FAIL_THRESHOLD. Default 3. */
  transportFailThreshold?: number;
  /** 0-based word index of `rejectedAt` in the EscrowCore job struct.
   *  Defaults to the calibrated 17 — verified against the chain, not an ABI.
   *  See external-funnel.ts for the three confirmations. */
  escrowRejectedAtWord?: number;
  signerAddress?: string;
  usdcAddress?: string;
  usdcDecimals: number;
  /** Verify settled jobs against real on-chain transfers. OFF by default: the
   *  log read is rate-limit sensitive, so the operator arms it deliberately. */
  payoutEvidenceEnabled: boolean;
  /** Override the payout SOURCE address. Defaults to /health's
   *  addresses.agentAccountCore — the contract USDC actually leaves. */
  payoutSourceAddress?: string;
  /** "owner/repo" of the MONITOR itself, for the self-freshness comparison. */
  selfRepo?: string;
  /** The commit this build came from — baked in as AVERRAY_GIT_SHA. */
  selfSha?: string;
  /** Working tree was dirty at image build — the sha alone would be a lie. */
  selfDirty?: boolean;
  /** Token for the compare call; a private repo returns 404 without one. */
  selfGithubToken?: string;
  githubApiBaseUrl?: string;
  /** Blocks scanned for Transfer logs (~24h at the chain's block time). */
  payoutLookbackBlocks: number;
  /** Gas attribution is off by default: a pass is ~174 RPC calls. */
  gasAttributionEnabled: boolean;
  /** How stale the gas snapshot may get before a background refresh. */
  gasRefreshMs: number;
  /** Settled-minus-confirmed gap tolerated as a window-boundary artifact. */
  payoutTolerance: number;
  /** A SECOND provider, so the proof is not one endpoint's opinion. */
  payoutCrossCheckRpcUrl: string;
  /** Internal URL of the backend's read-only Bank lane feed. Empty ⇒ no lane. */
  bankFeedUrl: string;
  /** Filesystem the monitor writes to. Container `/` sees real host capacity. */
  diskPath: string;
  /** Hostnames whose TLS leaf certificate expiry is watched. Empty ⇒ no probe. */
  certHosts: string[];
  /** Env keys tried as JWTs for their own `exp`. Unset keys are skipped. */
  expiryJwtEnvKeys: string[];
  /** Free-space floor in GiB — below this the disk probe goes red. */
  minDiskFreeGb: number;
  /** Free-space warning line in GiB. */
  warnDiskFreeGb: number;
  /** Native-gas floor in whole tokens (e.g. 0.1 DOT). 0 = don't threshold. */
  minGasNative: number;
  /** capabilityHealth keys that MUST be up; one dropping ⇒ red. Env
   *  PRODUCT_HEALTH_REQUIRED_CAPABILITIES (csv). Default blockchain,treasuryMutations. */
  requiredCapabilities: string[];
  /** Warning codes acknowledged as expected — while only these are present the
   *  capabilities probe stays ok; a NEW code ⇒ degraded (red if error/critical). Env
   *  PRODUCT_HEALTH_EXPECTED_WARNINGS (csv). */
  expectedWarnings: string[];
  /** /health round-trip latency thresholds (ms): degraded ≥ warn, red ≥ red. 0
   *  disables. Env PRODUCT_HEALTH_LATENCY_WARN_MS / PRODUCT_HEALTH_LATENCY_RED_MS. */
  latencyWarnMs: number;
  latencyRedMs: number;
  /** money_path: red at ≥ this many stuck (submitted-unsettled) jobs, or ≥ this many
   *  settlement-EXECUTION failures in 24h. 0 disables that arm. Env
   *  PRODUCT_HEALTH_MAX_STUCK / PRODUCT_HEALTH_MAX_FAILED_24H. */
  maxStuck: number;
  maxFailed24h: number;
  /** money_path: red at ≥ this many overdue reviews. Separate from stuck.
   *  Env PRODUCT_HEALTH_MAX_OVERDUE_REVIEW. Default 5. 0 disables the red arm. */
  maxOverdueReview: number;
  /** Settlement counts older than this (minutes) ⇒ degraded (stale record). Env
   *  PRODUCT_HEALTH_SETTLEMENT_MAX_STALE_MINUTES. */
  settlementMaxStaleMinutes: number;
  /** Treasury/pool USDC floors (whole tokens) → red when a pool drops below. 0 =
   *  show the balance without paging. Env PRODUCT_HEALTH_MIN_REWARD_BANK /
   *  PRODUCT_HEALTH_MIN_TREASURY_RESERVE / PRODUCT_HEALTH_MIN_AAC. */
  minRewardBank: number;
  minTreasuryReserve: number;
  /** Required explanation when the treasury-reserve floor is deliberately 0.
   *  Without it the reserve probe degrades instead of silently painting green. */
  treasuryReserveZeroReason?: string;
  minAac: number;
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Opt-in switch, same spelling as OPS_AUTOREMEDIATE_ENABLED. */
function truthy(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "true";
}

function csv(value: string | undefined, fallback: string): string[] {
  return (value ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);
}

function trimTrailingSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

// Direct eth-rpc per network for the signer-BALANCE probe (chain height reads
// /health instead). `WALLET_NETWORK` selects it; PRODUCT_HEALTH_RPC_URL overrides.
// Testnet uses the SAME canonical Hub eth-rpc the product settles on
// (deployments/testnet.json, all three backend RPC vars, and the indexer),
// verified live (chainId 420420417, USDC precompile answering). The old
// `testnet-passet-hub-eth-rpc.polkadot.io` host no longer resolves.
const NETWORK_ETH_RPC: Record<string, string> = {
  testnet: "https://eth-rpc-testnet.polkadot.io/",
};

/** Resolve the eth-rpc for the product's network (WALLET_NETWORK); testnet default. */
export function networkEthRpc(walletNetwork: string | undefined): string | undefined {
  return NETWORK_ETH_RPC[(walletNetwork || "testnet").toLowerCase()];
}

// A chain HALT pages on mainnet (settlement down) but not on a testnet (resets
// happen). `auth.chainId` from /health selects; PRODUCT_HEALTH_HALT_SEVERITY overrides.
const MAINNET_CHAIN_IDS = new Set<number>([420420419]); // Polkadot Hub mainnet (DOT). Testnet 420420417 → degraded.

/** Resolve halt severity: explicit override, else auto by chainId (mainnet → red). */
export function chainHaltStatus(chainId: number | undefined, override: string | undefined): ProbeStatus {
  if (override === "red" || override === "degraded") return override;
  return chainId !== undefined && MAINNET_CHAIN_IDS.has(chainId) ? "red" : "degraded";
}

export function loadProductHealthConfig(env: NodeJS.ProcessEnv = process.env): ProductHealthConfig {
  const base = env.AVERRAY_API_BASE_URL;
  const rpcUrl = env.PRODUCT_HEALTH_RPC_URL || networkEthRpc(env.WALLET_NETWORK);
  const rpcBackups = (env.PRODUCT_HEALTH_RPC_BACKUPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    apiBaseUrl: base ? trimTrailingSlash(base) : undefined,
    apiHealthPath: env.PRODUCT_HEALTH_API_PATH || "/health",
    rpcUrl,
    rpcBackups,
    rpcEndpoints: orderedRpcEndpoints(rpcUrl, rpcBackups),
    chainMaxStaleSeconds: num(env.PRODUCT_HEALTH_CHAIN_MAX_STALE_SECONDS, 600),
    haltSeverity: env.PRODUCT_HEALTH_HALT_SEVERITY || "auto",
    transportFailThreshold: Math.max(
      1,
      num(env.PRODUCT_HEALTH_TRANSPORT_FAIL_THRESHOLD, DEFAULT_TRANSPORT_FAIL_THRESHOLD),
    ),
    ...(env.PRODUCT_HEALTH_ESCROW_REJECTED_AT_WORD
      ? { escrowRejectedAtWord: Number(env.PRODUCT_HEALTH_ESCROW_REJECTED_AT_WORD) }
      : {}),
    signerAddress: env.PRODUCT_HEALTH_SIGNER_ADDRESS || undefined,
    usdcAddress: env.PRODUCT_HEALTH_USDC_ADDRESS || undefined,
    usdcDecimals: num(env.PRODUCT_HEALTH_USDC_DECIMALS, 6),
    payoutEvidenceEnabled: truthy(env.PRODUCT_HEALTH_PAYOUT_EVIDENCE_ENABLED),
    payoutSourceAddress: env.PRODUCT_HEALTH_PAYOUT_SOURCE_ADDRESS || undefined,
    selfRepo: env.PRODUCT_HEALTH_SELF_REPO || env.MONITOR_REPO || undefined,
    selfSha: env.AVERRAY_GIT_SHA || undefined,
    selfDirty: truthy(env.AVERRAY_GIT_DIRTY),
    selfGithubToken: env.PRODUCT_HEALTH_SELF_GITHUB_TOKEN || env.GITHUB_TOKEN || undefined,
    githubApiBaseUrl: env.GITHUB_API_BASE_URL || undefined,
    // A CEILING, not the window. The window itself is derived from the chain's
    // MEASURED block time (see resolvePayoutLookback) so it actually spans the
    // 24h it is compared against; this only bounds how far we are willing to
    // ask the RPC to scan. Lower it if eth_getLogs ranges are capped.
    //
    // Was 14400 with the comment "~24h at a 6s block time". The measured rate is
    // 2.112s, so that default spanned 8.4 HOURS while being compared against a
    // 24h ledger count — the short direction, which under-counts payouts and
    // manufactures a shortfall. Any deployment on the default was exposed to it;
    // mainnet only escaped by overriding to 43200 (still 25.3h, 5% long).
    payoutLookbackBlocks: num(env.PRODUCT_HEALTH_PAYOUT_LOOKBACK_BLOCKS, 60000),
    payoutTolerance: num(env.PRODUCT_HEALTH_PAYOUT_TOLERANCE, 1),
    payoutCrossCheckRpcUrl: (env.PRODUCT_HEALTH_PAYOUT_CROSSCHECK_RPC_URL ?? "").trim(),
    bankFeedUrl: (env.PRODUCT_HEALTH_BANK_FEED_URL ?? "").trim(),
    // Off by default. A pass is ~174 RPC calls against an endpoint that
    // rate-limits by answering 404, so the operator opts in knowingly.
    gasAttributionEnabled: truthy(env.PRODUCT_HEALTH_GAS_ATTRIBUTION_ENABLED),
    gasRefreshMs: num(env.PRODUCT_HEALTH_GAS_REFRESH_MS, 30 * 60 * 1000),
    diskPath: env.PRODUCT_HEALTH_DISK_PATH || "/",
    // Absent ⇒ the probe does not exist, rather than existing and reporting
    // that it has nothing to watch. A permanently-degraded probe on every
    // deployment that never configured it is the panel nobody reads.
    certHosts: (env.PRODUCT_HEALTH_CERT_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
    expiryJwtEnvKeys: (env.PRODUCT_HEALTH_EXPIRY_JWT_ENV_KEYS ?? "").split(",").map((k) => k.trim()).filter(Boolean),
    // Unlike the token floors (which default to 0 = can-never-go-red, because a
    // sensible balance is deployment-specific), disk exhaustion is universally
    // fatal, so these carry real defaults. Sized against the live box: 155 GiB
    // free, so 10/25 cannot fire spuriously.
    minDiskFreeGb: num(env.PRODUCT_HEALTH_MIN_DISK_FREE_GB, 10),
    warnDiskFreeGb: num(env.PRODUCT_HEALTH_WARN_DISK_FREE_GB, 25),
    minGasNative: num(env.PRODUCT_HEALTH_MIN_GAS_NATIVE, 0),
    requiredCapabilities: csv(env.PRODUCT_HEALTH_REQUIRED_CAPABILITIES, "blockchain,treasuryMutations"),
    expectedWarnings: csv(env.PRODUCT_HEALTH_EXPECTED_WARNINGS, "xcm_observer_staged,indexer_unavailable,gas_sponsor_disabled"),
    latencyWarnMs: num(env.PRODUCT_HEALTH_LATENCY_WARN_MS, 2000),
    latencyRedMs: num(env.PRODUCT_HEALTH_LATENCY_RED_MS, 10000),
    maxStuck: num(env.PRODUCT_HEALTH_MAX_STUCK, 5),
    maxFailed24h: num(env.PRODUCT_HEALTH_MAX_FAILED_24H, 3),
    maxOverdueReview: num(env.PRODUCT_HEALTH_MAX_OVERDUE_REVIEW, 5),
    settlementMaxStaleMinutes: num(env.PRODUCT_HEALTH_SETTLEMENT_MAX_STALE_MINUTES, 15),
    minRewardBank: num(env.PRODUCT_HEALTH_MIN_REWARD_BANK, 0),
    minTreasuryReserve: num(env.PRODUCT_HEALTH_MIN_TREASURY_RESERVE, 5),
    treasuryReserveZeroReason: env.PRODUCT_HEALTH_TREASURY_RESERVE_ZERO_REASON?.trim() || undefined,
    minAac: num(env.PRODUCT_HEALTH_MIN_AAC, 0),
  };
}

// ── Product /health payload (the product self-reports chain + signer state) ──

/** The slice of the Averray API `/health` payload the monitor reads. All optional
 *  — the product may omit fields, and every derivation degrades safely if so. */
export interface ProductHealthPayload {
  status?: string;
  auth?: { chainId?: number };
  serviceHealth?: {
    ok?: boolean;
    components?: {
      credentials?: {
        rolesAnywhere?: {
          ok?: boolean | null;
          state?: string | null;
          reason?: string | null;
          notAfter?: string | number | null;
        };
        badgeReceiptSigner?: {
          ok?: boolean | null;
          state?: string | null;
          reason?: string | null;
          kid?: string | null;
        };
        kms?: {
          ok?: boolean | null;
          state?: string | null;
          reason?: string | null;
          lastSignAt?: string | number | null;
        };
      };
    };
  };
  capabilityHealth?: Record<string, string>;
  warnings?: Array<{
    code?: string;
    severity?: string;
    message?: string;
    count?: number;
    sessionIds?: Array<string | number>;
    sessionId?: string | number;
  }>;
  components?: {
    blockchain?: {
      ok?: boolean;
      enabled?: boolean;
      blockNumber?: number;
      signerConfigured?: boolean;
      arbitratorSignerConfigured?: boolean;
    };
  };
  /** Settlement-flow counts (the backend's Redis record, not on-chain), per the
   *  locked /health contract. Absent ⇒ money_path degrades until the product ships it. */
  settlement?: {
    claimed24h?: number;
    submitted24h?: number;
    claimedNotSubmitted?: number;
    submittedNotSettled?: number;
    settled24h?: number;
    paidSettled24h?: number;
    zeroPaySettled24h?: number;
    stuck?: number;
    failed24h?: number;
    /** Served review buckets. waitingForMerge is normal work, not a stuck job. */
    waitingForMerge?: number;
    awaitingHumanReview?: number;
    overdueReview?: number;
    asOf?: string;
  };
  /** Contract addresses echoed from deployments/testnet.json (locked contract) so the
   *  monitor's balanceOf reads auto-follow a chain retarget. */
  addresses?: {
    token?: string;
    agentAccountCore?: string;
    escrowCore?: string;
    settlementSigner?: string;
    treasuryReserve?: string;
  };
  /** Reward bank = AgentAccountCore.positions(signer,USDC).liquid, computed by the
   *  product (so the monitor needs no positions() ABI). */
  rewardBank?: {
    liquid?: number | null;
    decimals?: number;
    asOf?: string;
  };
}

export interface ProductHealthFetch {
  /** AVERRAY_API_BASE_URL was set. */
  configured: boolean;
  /** The GET completed (any status). */
  reachable: boolean;
  /** Response was 2xx. */
  httpOk: boolean;
  status: number;
  url: string;
  body?: ProductHealthPayload;
  error?: string;
  /**
   * Set when the request died BELOW HTTP — no response ever arrived, so nothing
   * here is evidence about the product. Carries the cause code (ENOTFOUND, …)
   * dug out of undici's `cause` chain, which the outer "fetch failed" hides.
   */
  transport?: TransportFailure;
  /** Wall-clock ms for the /health GET round-trip. undefined when unconfigured. */
  latencyMs?: number;
}

// ── Helpers ─────────────────────────────────────────────────────────

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function joinUrl(base: string, path: string): string {
  return `${trimTrailingSlash(base)}/${path.replace(/^\/+/, "")}`;
}

/** Coerce a number|numeric-string to a finite number, else undefined. */
function pickNum(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function formatInt(n: number): string {
  return n.toLocaleString("en-US");
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

// ── Chain-advance tracker (a frozen chain still reports its last block) ──

/** Tracks when the chain's block height last advanced, so a frozen chain can be
 *  told apart from a live one. Pure state transition; the caller persists it. */
export interface ChainAdvance {
  lastBlock: number;
  lastAdvanceAtMs: number;
}

export function trackChainAdvance(
  prev: ChainAdvance | undefined,
  block: number | undefined,
  nowMs: number,
): ChainAdvance {
  if (block === undefined) return prev ?? { lastBlock: -1, lastAdvanceAtMs: nowMs };
  if (!prev || block > prev.lastBlock) return { lastBlock: block, lastAdvanceAtMs: nowMs };
  return prev; // block <= lastBlock: no advance — keep the old timestamp so staleness accrues.
}

// ── /health-derived probes (product_api + chain_height) ─────────────

/** Fetch the product's `/health` once; product_api + chain_height derive from it. */
export async function fetchProductHealth(input: {
  baseUrl?: string;
  healthPath: string;
  fetchImpl: typeof fetch;
}): Promise<ProductHealthFetch> {
  if (!input.baseUrl) {
    return { configured: false, reachable: false, httpOk: false, status: 0, url: "" };
  }
  const url = joinUrl(input.baseUrl, input.healthPath);
  const startedAt = Date.now();
  try {
    const res = await input.fetchImpl(url, { method: "GET", redirect: "follow" });
    const latencyMs = Date.now() - startedAt;
    let body: ProductHealthPayload | undefined;
    try {
      body = (await res.json()) as ProductHealthPayload;
    } catch {
      body = undefined;
    }
    return { configured: true, reachable: true, httpOk: res.ok, status: res.status, url, body, latencyMs };
  } catch (err) {
    // A throw here means no HTTP response arrived at all. Classify it so the
    // probe can say WHICH layer failed and with what code, instead of relaying
    // undici's uninformative outer "fetch failed".
    const transport = classifyTransportFailure(err);
    return {
      configured: true,
      reachable: false,
      httpOk: false,
      status: 0,
      url,
      error: errMsg(err),
      transport,
      latencyMs: Date.now() - startedAt,
    };
  }
}

/**
 * The transport fault behind an unreadable /health, if there was one.
 *
 * `configured && !reachable` ALWAYS means no HTTP response arrived — that is
 * what `reachable` records — so a fetch that failed without a classified error
 * still resolves to a transport fault, just an unnamed one. Returning undefined
 * there would quietly restore the old behaviour for exactly the callers that
 * hand-build a fetch result.
 */
function transportFaultOf(h: ProductHealthFetch): TransportFailure | undefined {
  if (!h.configured || h.reachable) return undefined;
  return h.transport ?? { kind: "transport", code: "UNKNOWN", message: h.error ?? "fetch failed" };
}

/** "product /health not readable from here — DNS resolution failed (ENOTFOUND)" */
function unreadableBecause(fault: TransportFailure): string {
  return `product /health not readable from here — ${describeTransportFailure(fault)}`;
}

/**
 * A dependent probe's reading when the one /health fetch they all share failed
 * below HTTP.
 *
 * `unknown`, never `degraded`-as-a-verdict: chain height, capabilities,
 * settlement counts and latency are all read OUT of that one response, so when
 * it never arrives we hold no evidence about any of them. Saying "money path
 * degraded" there is inventing a finding, and it was four of them at once on
 * 2026-08-06.
 *
 * Phrasing follows external_funnel's "funnel state unknown, not empty", which
 * has had this right all along: name the subject, say it is unknown, and say
 * what it is NOT being claimed to be.
 */
function unknownDependent(name: string, subject: string, notClaim: string, fault: TransportFailure): ProbeResult {
  return {
    name,
    // `degraded` is the compatibility floor for readers that predate `reading`
    // — amber and quiet. Anything that understands `reading` renders grey.
    status: "degraded",
    reading: "unknown",
    detail: `${subject} unknown, ${notClaim} — ${unreadableBecause(fault)}`,
  };
}

/**
 * Is the Averray product API answering? REAL as soon as AVERRAY_API_BASE_URL is set.
 *
 * ── TWO DIFFERENT CLAIMS ────────────────────────────────────────────────────
 *
 * An HTTP response — any HTTP response, including a 503 — is evidence about the
 * product, and this probe reds on it immediately.
 *
 * No HTTP response is evidence about the PATH. The probe knows it could not
 * reach the host from inside its own container; it does not know whether the
 * product is up, and on 2026-08-06 it was (200s served from outside for the
 * whole five-minute window in which this probe called it red).
 *
 * So a transport fault reports itself as what it is — unreachable from here,
 * with the cause code — and holds `unknown` until it has failed
 * `transportThreshold` consecutive cycles. Then it reds: not because we have
 * learned the product is down, but because a fault that has persisted that long
 * needs a human whichever side of the wire is broken. The claim stays honest at
 * both ends; only the volume changes.
 */
export function deriveProductApiProbe(
  h: ProductHealthFetch,
  opts: {
    /** Consecutive-failure run, threaded across ticks by the caller. */
    transportRun?: TransportFailureRun;
    /** Consecutive failing cycles before this pages. Default 3. */
    transportThreshold?: number;
  } = {},
): ProbeResult {
  const name = "product_api";
  if (!h.configured) return { name, status: "degraded", detail: "AVERRAY_API_BASE_URL not configured" };
  const fault = transportFaultOf(h);
  if (fault) {
    const threshold = Math.max(1, opts.transportThreshold ?? DEFAULT_TRANSPORT_FAIL_THRESHOLD);
    const run = opts.transportRun ?? { code: fault.code, consecutive: 1 };
    const cause = describeTransportFailure(fault);
    if (!transportFailureIsPageWorthy(run, threshold)) {
      return {
        name,
        status: "degraded",
        reading: "unknown",
        detail: `probe cannot reach ${h.url} — ${cause} · check ${run.consecutive} of ${threshold} · product state unknown from here, not down`,
      };
    }
    return {
      name,
      // RED, because it has persisted — but the reading is still unknown, so
      // every renderer words it as unreachable rather than as a product verdict.
      status: "red",
      reading: "unknown",
      detail: `probe cannot reach ${h.url} — ${cause} · ${run.consecutive} consecutive checks · unreachable from the monitor; whether the product is up is unknown from here`,
    };
  }
  if (!h.httpOk) return { name, status: "red", detail: `${h.url} → HTTP ${h.status}` };
  if (h.body?.serviceHealth?.ok === false) return { name, status: "red", detail: `${h.url} → service reports unhealthy` };
  const chainId = h.body?.auth?.chainId;
  return { name, status: "ok", detail: `${h.url} → ${h.status}${chainId ? ` · chain ${chainId}` : ""}` };
}

/** /health round-trip latency. Slow-but-reachable is degraded (working, just slow);
 *  ≥ redMs is red (effectively down). No response at all → unknown: the elapsed
 *  time before a DNS failure is not a latency measurement of anything, and
 *  product_api carries the reachability claim. */
export function deriveLatencyProbe(h: ProductHealthFetch, thresholds: { warnMs: number; redMs: number }): ProbeResult {
  const name = "api_latency";
  if (!h.configured) return { name, status: "degraded", detail: "AVERRAY_API_BASE_URL not configured" };
  const fault = transportFaultOf(h);
  if (fault) return unknownDependent(name, "round-trip latency", "not slow", fault);
  if (h.latencyMs === undefined) return { name, status: "degraded", detail: "no latency sample" };
  const ms = h.latencyMs;
  if (!h.reachable) return { name, status: "degraded", detail: `no response after ${ms}ms` };
  if (thresholds.redMs > 0 && ms >= thresholds.redMs) return { name, status: "red", detail: `/health ${ms}ms (≥ ${thresholds.redMs}ms)` };
  if (thresholds.warnMs > 0 && ms >= thresholds.warnMs) return { name, status: "degraded", detail: `/health ${ms}ms (≥ ${thresholds.warnMs}ms)` };
  return { name, status: "ok", detail: `/health ${ms}ms` };
}

/**
 * The three review buckets /health already computed.
 *
 * Absent when the payload does not carry them — an older backend keeps the
 * previous stuck/backlog reading. Present fields are rendered as served.
 * waitingForMerge is never folded into stuck or into awaiting review.
 */
function overdueSessionIds(
  warnings: ProductHealthPayload["warnings"],
): string[] | null {
  const warning = (warnings ?? []).find((item) => item.code === "github_pr_review_overdue");
  if (!warning) return null;
  const listed = Array.isArray(warning.sessionIds)
    ? warning.sessionIds
    : warning.sessionId !== undefined
      ? [warning.sessionId]
      : [];
  const ids = listed.filter((id) => typeof id === "string" || typeof id === "number").map(String);
  return ids.length > 0 ? ids : null;
}

function bucketText(label: string, value: number | undefined): string {
  return value === undefined ? `${label} not reported` : `${label} ${value}`;
}

function servedReviewBuckets(h: ProductHealthFetch): {
  waitingForMerge: number | undefined;
  awaitingHumanReview: number | undefined;
  overdueReview: number | undefined;
  detail: string;
  missing: boolean;
} | null {
  const s = h.body?.settlement;
  if (!s) return null;
  const waiting = pickNum(s.waitingForMerge);
  const awaiting = pickNum(s.awaitingHumanReview);
  const overdue = pickNum(s.overdueReview);
  if (waiting === undefined && awaiting === undefined && overdue === undefined) return null;
  const ids = overdueSessionIds(h.body?.warnings) ?? [];
  const idNote = ids.length > 0 ? ` (session ids ${ids.join(", ")})` : "";
  const missing = waiting === undefined || awaiting === undefined || overdue === undefined;
  const detail = [
    bucketText("waitingForMerge", waiting),
    bucketText("awaitingHumanReview", awaiting),
    `${bucketText("overdueReview", overdue)}${overdue === undefined ? "" : idNote}`,
  ].join(" · ");
  return { waitingForMerge: waiting, awaitingHumanReview: awaiting, overdueReview: overdue, detail, missing };
}

/** Money-path FLOW, from /health's settlement counts (the backend's Redis record).
 *  red on too many stuck (submitted-unsettled) jobs or settlement-EXECUTION failures
 *  in 24h; degraded on any below those, on stale counts, or before the product
 *  exposes the block. NOTE: failed24h must be execution failures (tx revert), NOT
 *  verifier rejections — a rejection is the protocol working correctly. */
export function deriveMoneyPathProbe(
  h: ProductHealthFetch,
  config: {
    maxStuck: number;
    maxFailed24h: number;
    /** Red at this many overdue reviews. Defaults to 5. Separate from maxStuck. */
    maxOverdueReview?: number;
    maxStaleMinutes: number;
    nowMs: number;
    /** Previous poll's current-state gauge. A positive value on both polls is
     *  a sustained verification/payout backlog rather than a transient handoff. */
    previousSubmittedNotSettled?: number | null;
  },
): ProbeResult {
  const name = "money_path";
  const fault = transportFaultOf(h);
  if (fault) return unknownDependent(name, "settlement state", "not stalled", fault);
  if (!h.configured || !h.reachable || !h.httpOk) {
    return { name, status: "degraded", detail: "settlement status unavailable (product /health not readable)" };
  }
  const s = h.body?.settlement;
  if (!s) return { name, status: "degraded", detail: "product /health does not expose settlement counts yet" };
  const stuck = pickNum(s.stuck) ?? 0;
  const failed = pickNum(s.failed24h) ?? 0;
  const settled = pickNum(s.settled24h) ?? 0;
  const claimedNotSubmitted = pickNum(s.claimedNotSubmitted);
  const submittedNotSettled = pickNum(s.submittedNotSettled);
  const previousSubmittedNotSettled = pickNum(config.previousSubmittedNotSettled);
  const submittedBacklogSustained =
    submittedNotSettled !== undefined &&
    submittedNotSettled > 0 &&
    previousSubmittedNotSettled !== undefined &&
    previousSubmittedNotSettled > 0;
  const withGauges = (detail: string): string => {
    const gauges: string[] = [];
    if (claimedNotSubmitted !== undefined && claimedNotSubmitted > 0) {
      gauges.push(`claimedNotSubmitted ${claimedNotSubmitted}`);
    }
    if (submittedNotSettled !== undefined && submittedNotSettled > 0) {
      gauges.push(
        submittedBacklogSustained
          ? `submittedNotSettled ${submittedNotSettled} across 2 consecutive probes`
          : `submittedNotSettled ${submittedNotSettled} (first observation)`,
      );
    }
    return gauges.length > 0 ? `${detail}; ${gauges.join(", ")}` : detail;
  };
  if (config.maxStaleMinutes > 0 && s.asOf) {
    const ageMs = config.nowMs - Date.parse(s.asOf);
    if (Number.isFinite(ageMs) && ageMs > config.maxStaleMinutes * 60_000) {
      return {
        name,
        status: "degraded",
        detail: withGauges(`settlement counts stale — asOf ${formatDuration(ageMs)} ago`),
      };
    }
  }
  const review = servedReviewBuckets(h);
  if (review) {
    // stuck is its own bucket: submitted work with no review or merge
    // disposition past stuckAfterMs. waitingForMerge is not that, and it does
    // not move the tone. overdueReview has its own threshold.
    const maxOverdue = config.maxOverdueReview ?? 5;
    const overdue = review.overdueReview;
    let status: ProbeResult["status"] = "ok";
    const raise = (next: ProbeResult["status"]) => {
      const rank = { ok: 0, degraded: 1, red: 2 };
      if (rank[next] > rank[status]) status = next;
    };
    if (config.maxStuck > 0 && stuck >= config.maxStuck) raise("red");
    else if (stuck > 0) raise("degraded");
    if (config.maxFailed24h > 0 && failed >= config.maxFailed24h) raise("red");
    else if (failed > 0) raise("degraded");
    if (overdue === undefined || review.missing) raise("degraded");
    else if (maxOverdue > 0 && overdue >= maxOverdue) raise("red");
    else if (overdue > 0) raise("degraded");
    const failedNote = failed > 0 ? ` · failed24h ${failed}` : "";
    const stuckNote = stuck > 0 ? ` · stuck ${stuck}` : "";
    const claimed = claimedNotSubmitted !== undefined && claimedNotSubmitted > 0
      ? `; claimedNotSubmitted ${claimedNotSubmitted}`
      : "";
    return { name, status, ...(review.missing ? {} : { reading: "observed" as const }),
      detail: `${review.detail}${stuckNote}${failedNote}${claimed}` };
  }
  // Legacy payloads predate the entire review breakdown.
  const measured = { name, reading: "observed" as const };
  if (config.maxStuck > 0 && stuck >= config.maxStuck) {
    return {
      ...measured,
      status: "red",
      detail: withGauges(`${stuck} jobs stuck (submitted, unsettled ≥ ${config.maxStuck})`),
    };
  }
  if (config.maxFailed24h > 0 && failed >= config.maxFailed24h) {
    return {
      ...measured,
      status: "red",
      detail: withGauges(`${failed} settlement failures in 24h (≥ ${config.maxFailed24h})`),
    };
  }
  if (stuck > 0 || failed > 0) {
    return {
      ...measured,
      status: "degraded",
      detail: withGauges(`stuck ${stuck}, failed24h ${failed}, settled24h ${settled}`),
    };
  }
  const healthyDetail = withGauges(`settled24h ${settled} (0 stuck, 0 failed)`);
  if (submittedBacklogSustained) {
    return { ...measured, status: "degraded", detail: healthyDetail };
  }
  return { ...measured, status: "ok", detail: healthyDetail };
}

// A capabilityHealth value counts as "up" when it's one of these; anything else
// (unavailable / staged / disabled / degraded / …) is treated as not-operational.
const HEALTHY_CAPABILITY_STATES = new Set(["enabled", "available", "ok", "ready", "healthy", "synced"]);
const CRITICAL_WARNING_SEVERITIES = new Set(["error", "critical", "fatal"]);

/** Product capability + dependency health, from /health's `capabilityHealth` +
 *  `warnings[]`. RED if a REQUIRED capability isn't up (money path down); DEGRADED
 *  on a NEW warning outside the acknowledged baseline (RED if it's error/critical);
 *  OK while only the acknowledged warnings are present. Unreadable /health →
 *  degraded (product_api carries the red). */
export function deriveCapabilityProbe(
  h: ProductHealthFetch,
  config: { requiredCapabilities: string[]; expectedWarnings: string[] },
): ProbeResult {
  const name = "capabilities";
  const fault = transportFaultOf(h);
  if (fault) return unknownDependent(name, "capability state", "not down", fault);
  if (!h.configured || !h.reachable || !h.httpOk) {
    return { name, status: "degraded", detail: "capability status unavailable (product /health not readable)" };
  }
  const caps = h.body?.capabilityHealth;
  if (!caps) return { name, status: "degraded", detail: "product /health did not report capabilityHealth" };
  const isUp = (v: unknown): boolean => HEALTHY_CAPABILITY_STATES.has(String(v ?? "").toLowerCase());
  const requiredDown = config.requiredCapabilities.filter((k) => !isUp(caps[k]));
  if (requiredDown.length > 0) {
    return { name, status: "red", detail: `required capability down: ${requiredDown.map((k) => `${k}=${caps[k] ?? "missing"}`).join(", ")}` };
  }
  const expected = new Set(config.expectedWarnings);
  const unexpected = (h.body?.warnings ?? []).filter((w) => w.code && !expected.has(w.code));
  if (unexpected.length > 0) {
    const critical = unexpected.some((w) => CRITICAL_WARNING_SEVERITIES.has(String(w.severity ?? "").toLowerCase()));
    return {
      name,
      status: critical ? "red" : "degraded",
      detail: `${critical ? "new CRITICAL" : "new"} capability warning: ${describeWarnings(unexpected)}`,
    };
  }
  return { name, status: "ok", detail: describeHealthyCapabilities(caps, h.body?.warnings ?? [], config) };
}

/**
 * Warnings in the words the PRODUCT already wrote, not its identifiers.
 *
 * This line reached a human as `new capability warning: external_posting_staged`
 * — a symbol out of a config file that says nothing about what is staged,
 * whether money is affected, or whether to act. Meanwhile /health was sending:
 *
 *   { "code": "xcm_observer_staged", "severity": "warning",
 *     "message": "XCM observer is staged." }
 *
 * The sentence was in the payload the whole time and this function is the layer
 * that dropped it. The operator's verdict on 2026-08-04 was "half of these I do
 * not even understand", which is the correct reading of a channel that speaks in
 * enum values.
 *
 * SORTED, because the identity of this line matters downstream. `probe-
 * transitions` keys an alert on the detail's shape, so `a, b` and `b, a` are two
 * different problems to it, and a warnings array that reorders would re-alert
 * saying nothing new. Sorting makes the set's rendering canonical.
 *
 * The code is kept in parentheses: the sentence is for reading, the code is what
 * you grep for and what appears in `expectedWarnings` when you acknowledge it.
 */
export function describeWarnings(
  warnings: ReadonlyArray<{ code?: string; message?: string }>,
): string {
  return warnings
    .map((w) => {
      const code = w.code ?? "unknown";
      const message = (w.message ?? "").trim();
      // No message is a fact about the warning, not a reason to invent one.
      return message ? `${message} (${code})` : code;
    })
    .sort((a, b) => a.localeCompare(b))
    .join(" · ");
}

/**
 * The detail line for a HEALTHY capability probe.
 *
 * It used to read "4/7 capabilities up, 2 acknowledged warnings", which was
 * arithmetically right and wrong three times over:
 *
 *  · `externalPostingWatcherLagSeconds: 160` shares the capabilityHealth object
 *    but is a METRIC, not a capability. It has no healthy state, so it counted
 *    as "not up" forever and made 7/7 unreachable by construction;
 *  · `xcmObserver: staged` and `gasSponsor: disabled` are deliberate, already
 *    acknowledged states — reading them as 2-of-3-broken invites someone to go
 *    fix a decision;
 *  · and the denominator buried the only number that gates money: whether the
 *    REQUIRED capabilities are up. That is what the probe reds on.
 *
 * So: lead with required, name the rest as the states they are, and show any
 * metric without judging it — nobody has decided what watcher lag is too much,
 * and inventing a threshold would manufacture an alarm.
 */
function describeHealthyCapabilities(
  caps: Record<string, unknown>,
  warnings: ReadonlyArray<{ code?: string; severity?: string }>,
  config: { requiredCapabilities: string[] },
): string {
  const isUp = (v: unknown): boolean => HEALTHY_CAPABILITY_STATES.has(String(v ?? "").toLowerCase());
  // A capability reports a STATE (a string). Anything numeric riding along in
  // the same object is telemetry, and must not be counted as a capability.
  const states = Object.entries(caps).filter(([, v]) => typeof v === "string");
  const metrics = Object.entries(caps).filter(([, v]) => typeof v === "number");

  const required = config.requiredCapabilities;
  const requiredUp = required.filter((k) => isUp(caps[k])).length;
  const parts = [`${requiredUp}/${required.length} required up`];

  const notUp = states.filter(([, v]) => !isUp(v));
  if (notUp.length > 0) {
    const named = notUp.map(([k, v]) => `${k} ${String(v).toLowerCase()}`).join(", ");
    // Every warning is on the expected list in this branch (an unexpected one
    // returns degraded above), so the states are accounted-for by definition.
    parts.push(`${named}${warnings.length > 0 ? " (acknowledged)" : ""}`);
  }

  for (const [key, value] of metrics) parts.push(`${describeMetricKey(key)} ${value}${key.endsWith("Seconds") ? "s" : ""}`);
  return parts.join(" · ");
}

/** `externalPostingWatcherLagSeconds` → "external-posting watcher lag". */
function describeMetricKey(key: string): string {
  return key
    .replace(/Seconds$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/^external posting/, "external-posting");
}

/** Chain reachable + producing blocks, per the product's own /health. Unreadable
 *  /health → degraded (product_api carries the red; never double-page). A frozen
 *  height (static past the window) → `haltStatus` (red on mainnet, degraded on a
 *  testnet freeze), never a green on a stopped chain. */
export function deriveChainProbe(
  h: ProductHealthFetch,
  staleness?: {
    staticForMs: number;
    maxStaleSeconds: number;
    haltStatus: ProbeStatus;
    /** Absolute age (s) of the latest block from a chain-matched RPC. When present
     *  it's authoritative (no startup blind window); undefined ⇒ fall back to the
     *  cross-poll block-advance tracker. */
    blockAgeSec?: number;
  },
): ProbeResult {
  const name = "chain_height";
  const fault = transportFaultOf(h);
  if (fault) return unknownDependent(name, "chain height", "not halted", fault);
  if (!h.configured || !h.reachable || !h.httpOk) {
    return { name, status: "degraded", detail: "chain status unavailable (product /health not readable)" };
  }
  const bc = h.body?.components?.blockchain;
  if (!bc) return { name, status: "degraded", detail: "product /health did not report a blockchain component" };
  const chainId = h.body?.auth?.chainId;
  const tag = chainId ? ` · chain ${chainId}` : "";
  if (bc.ok === false) return { name, status: "red", detail: `product reports its blockchain component unhealthy${tag}` };
  const block = pickNum(bc.blockNumber);
  if (block === undefined) return { name, status: "degraded", detail: `blockchain healthy but no block height reported${tag}` };
  if (block <= 0) return { name, status: "red", detail: `chain reports block ${block}${tag}` };
  if (staleness && staleness.maxStaleSeconds > 0) {
    const { blockAgeSec, maxStaleSeconds, staticForMs, haltStatus } = staleness;
    if (blockAgeSec !== undefined) {
      // Absolute block age (chain-matched RPC) — fires immediately, no blind window.
      if (blockAgeSec > maxStaleSeconds) {
        return {
          name,
          status: haltStatus,
          detail: `chain not advancing — last block ${formatDuration(blockAgeSec * 1000)} old (block #${formatInt(block)})${tag}`,
        };
      }
    } else if (staticForMs >= maxStaleSeconds * 1000) {
      // Fallback: no chain-matched RPC → cross-poll tracker (has a startup blind window).
      return {
        name,
        status: haltStatus,
        detail: `chain not advancing — block #${formatInt(block)} static for ${formatDuration(staticForMs)}${tag}`,
      };
    }
  }
  return { name, status: "ok", detail: `block #${formatInt(block)}${tag}` };
}

// ── Direct eth-RPC signer-balance probe (the only source of real balances) ──

/** Minimal eth JSON-RPC call; returns the raw `result` (may be a string or object). */
async function ethRpcRaw(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const res = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(
        `${method} → RPC endpoint misconfigured (HTTP 404: JSON-RPC route not found)`,
      );
    }
    if (res.status === 429) {
      throw new Error(`${method} → RPC endpoint throttled (HTTP 429)`);
    }
    throw new Error(`${method} → RPC endpoint HTTP ${res.status}`);
  }
  const json = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (json.error) throw new Error(`${method}: ${json.error.message ?? "rpc error"}`);
  if (json.result === undefined || json.result === null) throw new Error(`${method}: missing result`);
  return json.result;
}

/** eth JSON-RPC call whose result is a hex string (eth_call, eth_getBalance, …). */
async function ethRpc(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch,
): Promise<string> {
  const result = await ethRpcRaw(rpcUrl, method, params, fetchImpl);
  if (typeof result !== "string") throw new Error(`${method}: expected a string result`);
  return result;
}

/**
 * keccak256("ReservationSettled(bytes32,address,address,address,uint256)") — the
 * AgentAccountCore event a reward payout emits.
 *
 * NOT the ERC-20 Transfer topic. USDC here is asset 1337 behind the precompile
 * at 0x…1200000, which bridges to the Substrate assets pallet: a transfer is a
 * PALLET event and never enters EVM log space. Verified on mainnet 2026-07-29 —
 * that address has emitted zero logs, and there is not a single ERC-20 Transfer
 * topic anywhere on the chain. Watching for one finds nothing forever, which is
 * indistinguishable from total payout failure.
 *
 * `eth_getLogs` itself works fine (368 logs over a ~130k-block window); an
 * earlier 200-block sample of a mostly-empty chain wrongly suggested otherwise.
 * Our own contracts emit normally, so the payout is read from OUR event — which
 * is better evidence anyway: it is semantic, correlates 1:1 with a settlement,
 * and is independent of the backend's own claim, which is the entire point.
 *
 * Layout (indexed → topics, the rest → data):
 *   topic1 reservationId · topic2 account · topic3 recipient
 *   data[0] asset · data[1] amount
 *
 * topic1 is a RESERVATION id, not a job id — this said jobId until a mainnet
 * read disproved it. One settlement transaction emits a payout leg and a fee leg
 * with DIFFERENT topic1 values (tx 0x7afd7fbf: 0x50f48b3a and 0xf541d2ab), so
 * joining settlements to jobs on topic1 silently matches nothing. Bridge through
 * the transaction hash instead.
 *
 * ── NOT EVERY SETTLEMENT IS A PAYOUT ───────────────────────────────────────
 *
 * The 5% protocol fee is credited by this SAME event, distinguished only by
 * topic3 being the fee treasury. Counting those as payouts inflates the
 * on-chain side of the comparison — and because a fee arrives on every
 * fee-bearing settlement, the inflation is PERMANENT: three genuinely missing
 * payouts plus three fee credits net to zero, and `shortfall` can never fire.
 *
 * Verified on mainnet 2026-08-02: the panel read 19 confirmed against 16
 * settled, and the excess of exactly 3 was exactly the 3 fee credits. So the
 * recipient is checked here, and fees are reported separately rather than
 * folded into the payout total.
 */
/** paidSettled24h is a rolling 24h count, so that is what the window must span. */
const PAYOUT_COMPARISON_HOURS = 24;
/** Blocks sampled to measure block time — long enough to smooth jitter. */
const PAYOUT_BLOCK_TIME_SAMPLE = 2000;

const RESERVATION_SETTLED_TOPIC = "0x3cdc0be5ec7141f2342208f6404c1b1852936343f0edf1fda179e6c9f46573ee";

/** Pad an address to a 32-byte topic. */
function addressTopic(address: string): string {
  return `0x${address.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
}

/** One 32-byte word of a log's `data`, or undefined when it is not there. */
function dataWord(data: unknown, index: number): string | undefined {
  if (typeof data !== "string") return undefined;
  const body = data.replace(/^0x/, "");
  const start = index * 64;
  return body.length >= start + 64 ? body.slice(start, start + 64) : undefined;
}

/**
 * The payout verdict. PURE — the tolerance reasoning is the delicate part, so
 * it's testable without a chain.
 *
 * The two counts come from different clocks: `paidSettled24h` is the product's
 * rolling 24h payment-expected count, while the log read is an approximate
 * block window. A small mismatch is a boundary artifact, not a lost payout, so
 * a shortfall inside `tolerance` is still "confirmed" — crying wolf on an
 * off-by-one would train the operator to ignore the one that matters.
 */
/** How far the real span may drift from the target before we distrust it. */
const WINDOW_FIT_TOLERANCE = 0.2;

/**
 * Does the configured block lookback actually span the period it is compared
 * against? PURE — the measurement is injected, so the boundary is testable.
 *
 * Reports on the INSTRUMENT, never on the money. "suspect" means this probe may
 * be misconfigured; it never means a payout failed.
 */
export function decideWindowFit(input: {
  /** Measured seconds per block; null when the chain could not be sampled. */
  blockSeconds: number | null;
  lookbackBlocks: number;
  /** The period the count is compared against — settled24h ⇒ 24. */
  targetHours: number;
}): WindowFit {
  if (input.blockSeconds === null || !Number.isFinite(input.blockSeconds) || input.blockSeconds <= 0) {
    return {
      status: "unknown",
      // Unmeasured is NOT "fine". Say we could not check rather than implying a pass.
      detail: "block time not measured — window fit unchecked",
      blockSeconds: null,
      spanHours: null,
    };
  }
  const spanHours = (input.lookbackBlocks * input.blockSeconds) / 3600;
  const ratio = spanHours / input.targetHours;
  const blockSeconds = Number(input.blockSeconds.toFixed(3));
  const span = Number(spanHours.toFixed(1));
  if (Math.abs(ratio - 1) <= WINDOW_FIT_TOLERANCE) {
    return {
      status: "ok",
      detail: `window spans ~${span}h at ${blockSeconds}s/block (target ${input.targetHours}h)`,
      blockSeconds,
      spanHours: span,
    };
  }
  // Short is the dangerous direction: it under-counts and manufactures a
  // shortfall. Long merely over-counts, which decidePayoutEvidence reads as
  // "confirmed". Name the direction so the fix is obvious.
  const suggested = Math.round((input.targetHours * 3600) / input.blockSeconds);
  return {
    status: "suspect",
    detail: `window spans ~${span}h at a measured ${blockSeconds}s/block, not the ${input.targetHours}h it is compared against — ${
      ratio < 1 ? "too SHORT, which under-counts payouts" : "longer than the comparison period"
    }; ~${suggested} blocks would match`,
    blockSeconds,
    spanHours: span,
  };
}

/**
 * Size the log window from the chain's MEASURED block time.
 *
 * decideWindowFit already computed the right number and only ever printed it:
 * `~40909 blocks would match`. Reporting the correct window while continuing to
 * scan the wrong one leaves the operator to reconcile two numbers by hand,
 * every day, forever.
 *
 * The configured value becomes a CEILING rather than the window. It exists for
 * RPCs that cap eth_getLogs ranges, and that is a limit on what we may ask for —
 * not a statement about how long 24 hours is.
 *
 * Falling back to the ceiling when the chain cannot be sampled is deliberate:
 * an unmeasured block time is exactly when a guess is least trustworthy, so the
 * behaviour stays what the operator configured, and decideWindowFit reports the
 * fit as "unchecked" rather than implying a pass.
 *
 * When the ceiling binds, the window is SHORT — the dangerous direction, which
 * under-counts payouts and manufactures a shortfall. That is not silently
 * accepted: the same decideWindowFit call flags it as `suspect` and names the
 * direction.
 */
export function resolvePayoutLookback(input: {
  blockSeconds: number | null;
  /** Upper bound on blocks we are willing to scan. */
  maxBlocks: number;
  targetHours: number;
}): { blocks: number; derived: boolean } {
  const { blockSeconds, maxBlocks, targetHours } = input;
  if (blockSeconds === null || !Number.isFinite(blockSeconds) || blockSeconds <= 0) {
    return { blocks: maxBlocks, derived: false };
  }
  const wanted = Math.round((targetHours * 3600) / blockSeconds);
  return { blocks: Math.min(wanted, maxBlocks), derived: true };
}

/**
 * Measure seconds per block from two real block timestamps.
 *
 * Never throws and never guesses: any failure returns null, which
 * decideWindowFit reports as "unchecked" rather than as a pass.
 */
export async function measureBlockSeconds(input: {
  rpcUrl?: string;
  sampleBlocks: number;
  fetchImpl: typeof fetch;
}): Promise<number | null> {
  if (!input.rpcUrl || input.sampleBlocks <= 0) return null;
  try {
    const head = Number(BigInt(await ethRpc(input.rpcUrl, "eth_blockNumber", [], input.fetchImpl)));
    const earlier = Math.max(0, head - input.sampleBlocks);
    if (earlier >= head) return null;
    const [a, b] = await Promise.all([
      blockTimestamp(input.rpcUrl, head, input.fetchImpl),
      blockTimestamp(input.rpcUrl, earlier, input.fetchImpl),
    ]);
    if (a === null || b === null || a <= b) return null;
    return (a - b) / (head - earlier);
  } catch {
    return null;
  }
}

async function blockTimestamp(rpcUrl: string, block: number, fetchImpl: typeof fetch): Promise<number | null> {
  const raw = await ethRpcRaw(rpcUrl, "eth_getBlockByNumber", [`0x${block.toString(16)}`, false], fetchImpl);
  const ts = (raw as { timestamp?: unknown } | null)?.timestamp;
  if (typeof ts !== "string") return null;
  const parsed = Number(BigInt(ts));
  return Number.isFinite(parsed) ? parsed : null;
}

export function decidePayoutEvidence(input: {
  confirmedCount: number | null;
  confirmedUsdc: number | null;
  /** Terminal sessions for which payment is expected. */
  settledCount: number | null;
  /** Terminal sessions which intentionally released no worker payout. */
  zeroPayCount?: number | null;
  windowBlocks: number | null;
  tolerance: number;
  unverifiedReason?: string;
  /** Whether the block window really spans the comparison period. */
  window?: WindowFit;
}): PayoutEvidence {
  const base = {
    confirmedCount: input.confirmedCount,
    confirmedUsdc: input.confirmedUsdc,
    settledCount: input.settledCount,
    zeroPayCount: input.zeroPayCount ?? null,
    windowBlocks: input.windowBlocks,
    ...(input.window ? { window: input.window } : {}),
  };
  if (input.confirmedCount === null) {
    return {
      ...base,
      status: "unverified",
      detail: input.unverifiedReason ?? "payout evidence unverified",
    };
  }
  const paid = `${input.confirmedCount} payout${input.confirmedCount === 1 ? "" : "s"} confirmed on-chain${
    input.confirmedUsdc !== null ? ` (${input.confirmedUsdc.toFixed(2)} USDC)` : ""
  }`;
  if (input.settledCount === null) {
    // An older backend cannot distinguish payment-expected terminals from
    // deliberate zero-pay rejections. Never fall back to the old total-terminal
    // arithmetic: the independent read remains real, but the comparison is not.
    return {
      ...base,
      status: "unverified",
      detail: `${paid} · payment-expected settlement count unavailable`,
    };
  }
  const ledger = payoutExpectationDetail(input.settledCount, input.zeroPayCount);
  // A 100% miss is overwhelmingly a MISCONFIGURED FILTER, not 100% payout
  // failure: point this at the wrong address or topic and you observe exactly
  // zero events, which is indistinguishable from total failure. That is not
  // hypothetical, and it has now happened twice — first watching the signer EOA
  // instead of AgentAccountCore ("12 unaccounted for" on a live money board),
  // then watching for an ERC-20 Transfer the USDC precompile never emits. The
  // deployed event signature can also drift from the contract source (it has:
  // the live ReservationSettled carries a jobId the checked-in source lacks),
  // so a silent zero stays a question about the INSTRUMENT, not the money.
  // Refuse to accuse the money until the instrument has proven it can see
  // anything at all; one observed transfer is enough to trust it.
  if (input.confirmedCount === 0) {
    return {
      ...base,
      status: "unverified",
      detail: `no payout events found on the configured payout contract while ${ledger} — check the contract address and event topic before suspecting the payouts`,
    };
  }
  const shortfall = input.settledCount - input.confirmedCount;
  if (shortfall > input.tolerance) {
    // A shortfall computed over a window that does not span the comparison
    // period is not evidence about money — it is arithmetic on mismatched
    // units. This exact case shipped: a lookback sized for 6s blocks on a
    // ~2.1s chain covered 8h against a 24h settled count and would have posted
    // a permanent "12 unaccounted for" on a system paying every job. An
    // untrustworthy instrument SUPPRESSES the accusation; it never creates one.
    if (input.window?.status === "suspect") {
      return {
        ...base,
        status: "unverified",
        detail: `cannot compare: ${input.window.detail} — fix the window before reading ${shortfall} unaccounted for as a payout problem`,
      };
    }
    return {
      ...base,
      status: "shortfall",
      detail: `${paid} · ${ledger} · ${shortfall} job${shortfall === 1 ? " was" : "s were"} approved and released value on our ledger with no on-chain proof; windows are approximate, investigate`,
    };
  }
  return { ...base, status: "confirmed", detail: `${paid} · ${ledger}` };
}

function payoutExpectationDetail(paidSettledCount: number, zeroPayCount: number | null | undefined): string {
  if (zeroPayCount === null || zeroPayCount === undefined) {
    return `${paidSettledCount} expected payment · zero-pay settlement count unavailable`;
  }
  const totalSettledCount = paidSettledCount + zeroPayCount;
  return `${totalSettledCount} settled — ${paidSettledCount} expected payment · ${zeroPayCount} settled with zero payout (rejected)`;
}

/**
 * Read AgentAccountCore `ReservationSettled` logs over a recent block window —
 * the on-chain record of a reward actually leaving the reward bank.
 *
 * Guarded the same way balances are (#543): logs are only trusted from an
 * endpoint on the product's chain, because a wrong-chain endpoint would return
 * a confident, wrong payout count. Any failure → null (unverified), never a
 * zero that would read as "nothing paid".
 */
/**
 * The shape of "no payout evidence", in one place.
 *
 * Five separate exits return it — unconfigured, wrong chain, malformed
 * response, read failure, feature off — and each used to spell the literal
 * out. Adding a field meant remembering all five, and a missed one is not a
 * type error when the field is optional. It is a seam so they cannot drift.
 */
function noPayoutRead(reason?: string): {
  count: null; usdc: null; windowBlocks: null; feeCount: null; feeUsdc: null;
  feesSeparated: false; payoutBlocks: number[]; latestBlock: null; fromBlock: null; reason?: string;
} {
  return {
    count: null, usdc: null, windowBlocks: null, feeCount: null, feeUsdc: null,
    // Empty, never a populated array: no read means no observations, and an
    // hourly row built from [] must render as "not read", not as a quiet day.
    feesSeparated: false, payoutBlocks: [], latestBlock: null, fromBlock: null,
    ...(reason ? { reason } : {}),
  };
}

export async function readPayoutTransfers(input: {
  rpcUrl?: string;
  /**
   * The contract that EMITS the payout event — AgentAccountCore, which is also
   * where the reward bank lives as an in-contract position (see #558). The
   * signer EOA merely sends the transaction and pays gas, so watching the
   * signer finds nothing and looks exactly like total payout failure — which is
   * precisely what it did on the first live run (12 settled, 0 found).
   */
  sourceAddress?: string;
  usdcAddress?: string;
  usdcDecimals: number;
  lookbackBlocks: number;
  expectedChainId?: number;
  /**
   * The protocol-fee treasury. A settlement to THIS recipient is revenue, not a
   * payout, and must not be counted as one — see the header.
   *
   * Optional, and its absence is reported rather than assumed away: without it
   * the two cannot be told apart, so `feesSeparated` is false and the caller
   * must not claim the payout count is fee-free.
   */
  feeRecipientAddress?: string;
  /**
   * Read this EXACT block range instead of "the last N blocks up to latest".
   *
   * The cross-check asks two providers the same question, and "the last N
   * blocks" is not the same question twice: each resolves `latest` against its
   * own view of the tip. Pinning both sides is what makes a difference in the
   * answers mean something.
   */
  range?: { fromBlock: number; toBlock: number };
  fetchImpl: typeof fetch;
}): Promise<{
  count: number | null;
  usdc: number | null;
  windowBlocks: number | null;
  /** Settlements whose recipient was the fee treasury. null when unknowable. */
  feeCount: number | null;
  feeUsdc: number | null;
  /** False when no treasury address was supplied — count may include fees. */
  feesSeparated: boolean;
  /**
   * Block number of each counted PAYOUT, so throughput can be sliced into
   * hours. Fee settlements are excluded exactly as they are from `count` — a
   * revenue credit drawn in the payout row would overstate throughput on
   * precisely the fee-bearing jobs the external funnel exists to watch.
   */
  payoutBlocks: number[];
  /** The range actually read, so a slice knows whether it was observed. */
  latestBlock: number | null;
  fromBlock: number | null;
  reason?: string;
}> {
  if (!input.rpcUrl || !input.sourceAddress || !input.usdcAddress) {
    return noPayoutRead(
      !input.sourceAddress
        ? "payout evidence not configured — no payout source address (/health addresses.agentAccountCore, or PRODUCT_HEALTH_PAYOUT_SOURCE_ADDRESS)"
        : "payout evidence not configured (RPC / USDC address)",
    );
  }
  try {
    if (input.expectedChainId !== undefined) {
      const actual = Number(BigInt(await ethRpc(input.rpcUrl, "eth_chainId", [], input.fetchImpl)));
      if (actual !== input.expectedChainId) {
        return noPayoutRead(
          `payout evidence unverified — RPC is on chain ${actual}, product is on ${input.expectedChainId}`,
        );
      }
    }
    // A pinned range skips the head read entirely — asking each provider for
    // its own `latest` is precisely what the pin exists to avoid.
    const latest = input.range
      ? input.range.toBlock
      : Number(BigInt(await ethRpc(input.rpcUrl, "eth_blockNumber", [], input.fetchImpl)));
    const fromBlock = input.range ? input.range.fromBlock : Math.max(0, latest - input.lookbackBlocks);
    const logs = await ethRpcRaw(
      input.rpcUrl,
      "eth_getLogs",
      [{
        fromBlock: `0x${fromBlock.toString(16)}`,
        toBlock: input.range ? `0x${input.range.toBlock.toString(16)}` : "latest",
        // The CONTRACT THAT EMITS the payout event, not the token.
        address: input.sourceAddress,
        topics: [RESERVATION_SETTLED_TOPIC],
      }],
      input.fetchImpl,
    );
    if (!Array.isArray(logs)) {
      return noPayoutRead("payout evidence unverified — eth_getLogs returned no array");
    }
    let total = 0n;
    let counted = 0;
    let feeTotal = 0n;
    let feeCounted = 0;
    // Where each PAYOUT landed, for slicing throughput into hours. Pushed only
    // on the payout branch, so a fee credit can never inflate an hour.
    const payoutBlocks: number[] = [];
    const wantAsset = input.usdcAddress.toLowerCase().replace(/^0x/, "").padStart(64, "0");
    // Padded to a 32-byte topic so it compares against topic3 directly.
    const feeTopic = input.feeRecipientAddress
      ? `0x${input.feeRecipientAddress.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`
      : null;
    for (const entry of logs) {
      const data = (entry as { data?: unknown }).data;
      // data[0] is the ASSET. Counting a DOT settlement as USDC would break the
      // unit invariant the same way the display math once did, so a payout in
      // another asset is skipped rather than folded into a USDC total.
      const asset = dataWord(data, 0);
      if (asset === undefined || asset.toLowerCase() !== wantAsset) continue;
      // data[1] is the AMOUNT. Reading the whole `data` as one integer — which
      // is right for a single-word Transfer — would be off by ~10^48 here.
      const amount = dataWord(data, 1);
      if (amount === undefined) continue;

      // topic3 is the recipient. A settlement to the fee treasury is REVENUE,
      // and folding it into payouts is what let the on-chain side run
      // permanently ahead of the ledger.
      const topics = (entry as { topics?: unknown }).topics;
      const recipient = Array.isArray(topics) && typeof topics[3] === "string" ? topics[3].toLowerCase() : null;
      const isFee = feeTopic !== null && recipient === feeTopic;

      // Absent on a pending log, which cannot be placed in an hour. The COUNT
      // still includes it — a payout with no block is still a payout — so the
      // hourly total can legitimately trail the headline count. The renderer
      // says so rather than letting the two quietly disagree.
      const rawBlock = (entry as { blockNumber?: unknown }).blockNumber;
      const blockNumber = typeof rawBlock === "string" ? Number(BigInt(rawBlock)) : null;

      const countPayout = () => {
        counted += 1;
        if (blockNumber !== null && Number.isFinite(blockNumber)) payoutBlocks.push(blockNumber);
      };
      try {
        const value = BigInt(`0x${amount}`);
        if (isFee) { feeTotal += value; feeCounted += 1; } else { total += value; countPayout(); }
      } catch {
        // A malformed value is not a reason to under-report the count.
        if (isFee) feeCounted += 1; else countPayout();
      }
    }
    return {
      count: counted,
      usdc: Number(total) / 10 ** input.usdcDecimals,
      windowBlocks: latest - fromBlock,
      payoutBlocks,
      latestBlock: latest,
      fromBlock,
      // null, not 0, when we cannot tell fees from payouts: zero would be a
      // claim that no fees were taken, which is a different statement from
      // "we could not look".
      feeCount: feeTopic === null ? null : feeCounted,
      feeUsdc: feeTopic === null ? null : Number(feeTotal) / 10 ** input.usdcDecimals,
      feesSeparated: feeTopic !== null,
    };
  } catch (error) {
    // Rate limit, capped range, dead endpoint — all unverified, never "0 paid".
    return noPayoutRead(
      `payout evidence unverified — log read failed (${describeFeedError(error, input.rpcUrl)})`,
    );
  }
}

// erc20 balanceOf(address) selector.
const BALANCE_OF_SELECTOR = "0x70a08231";

function encodeBalanceOf(address: string): string {
  return BALANCE_OF_SELECTOR + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

// Protocol revenue = the fee treasury's AgentAccountCore *position*, not an
// ERC20 balanceOf. treasuryAccount() (0x339b2cff) is read off the live
// EscrowCore so the address is derived from chain, never hardcoded; then
// positions(treasury, USDC) (0x4bd21445) returns 6 words, [0] = liquid.
const TREASURY_ACCOUNT_SELECTOR = "0x339b2cff";
const POSITIONS_SELECTOR = "0x4bd21445";

/**
 * Who receives the protocol fee, according to the contract that charges it.
 *
 * Read from EscrowCore rather than taken from `/health.addresses.treasuryReserve`
 * — those two happen to be the same account on mainnet today, and the payout
 * split would be silently wrong the moment they are not. The contract is the
 * authority on where its own fee goes.
 *
 * Returns null on any failure, so the caller reports "cannot separate fees"
 * rather than splitting on a guess.
 */
export async function readGasAttributionCache(input: {
  config: ProductHealthConfig;
  settledCount: number | null;
  escrowCore?: string;
  agentAccountCore?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
}): Promise<GasSpendSnapshot | GasUnreadable | GasInProgress | GasDisabled | null> {
  return gasAttribution(input);
}

/**
 * Gas attribution, held ACROSS heartbeats.
 *
 * A module-level singleton because the cache is the entire point: a pass is
 * ~174 RPC calls, and rebuilding it per heartbeat would defeat the cadence it
 * exists to provide. Created on the first call that has the contract addresses,
 * since those come from the product's /health rather than from config.
 *
 * Returns the last snapshot immediately — never blocking — or null before the
 * first success. Null renders as "not measured"; an empty breakdown would
 * render as "0 DOT", which reads as free.
 */
let gasCache: GasSpendCache | null = null;
/** Read through a closure so the per-job divisor is the CURRENT settled count,
 *  not whatever it happened to be when the cache was first built. */
let gasSettledCount: number | null = null;

function gasAttribution(input: {
  config: ProductHealthConfig;
  settledCount: number | null;
  escrowCore?: string;
  agentAccountCore?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
}): GasSpendSnapshot | GasUnreadable | GasInProgress | GasDisabled | null {
  const { config } = input;
  if (!config.gasAttributionEnabled) {
    return { disabled: true, reason: "gas attribution off (PRODUCT_HEALTH_GAS_ATTRIBUTION_ENABLED)" };
  }
  const contracts = [input.escrowCore, input.agentAccountCore].filter(
    (a): a is string => typeof a === "string" && a.length > 0,
  );
  const endpoints = rpcEndpointsOf(config);
  const missing: string[] = [];
  if (endpoints.length === 0) missing.push("no RPC URL");
  if (!config.signerAddress) missing.push("no signer address");
  if (contracts.length === 0) missing.push("no contract addresses from /health");
  if (missing.length > 0) {
    const cached = gasCache?.read(input.nowMs);
    if (cached && "totalDot" in cached) return cached;
    return {
      unreadable: true,
      reason: `gas attribution not configured — ${missing.join(", ")}`,
      at: input.nowMs,
    };
  }

  gasSettledCount = input.settledCount;
  const signerAddress = config.signerAddress!;
  gasCache ??= createGasSpendCache({
    read: async () => {
      const attempt = await readChainWithFailover({
        endpoints,
        read: (url) =>
          readGasSpend({
            rpcUrl: url,
            contracts,
            signerAddress,
            lookbackBlocks: config.payoutLookbackBlocks,
            fetchImpl: fetchWithTimeout(input.fetchImpl),
          }),
        reject: (result) => result.reason ?? null,
      });
      if (!attempt.ok) {
        return { txs: [], otherSenders: [], truncated: false, blocksScanned: 0, reason: attempt.detail };
      }
      return { ...attempt.attempt.value, rpcHost: attempt.attempt.host };
    },
    settledCount: () => gasSettledCount,
    labels: ESCROW_V2_SELECTORS,
    refreshMs: config.gasRefreshMs,
    // No logger dependency here: this module is imported by tests that do not
    // stand one up, and a probe module quietly acquiring a logging side effect
    // is how a pure-ish boundary erodes. The reason is carried ON the snapshot
    // as `staleReason`, which is where a reader will actually see it.
    onError: () => {},
  });

  gasCache.maybeRefresh(input.nowMs);
  return gasCache.read(input.nowMs);
}

let crossCheckCache: CrossCheckCache | null = null;
let crossCheckConfigured: boolean | null = null;
/** Latest call, so a cache created on an earlier tick still reads the current config. */
let crossCheckLatest: {
  config: ProductHealthConfig;
  sourceAddress?: string;
  chainId?: number;
  fetchImpl: typeof fetch;
} | null = null;

/**
 * Ask a SECOND provider the same pinned question, weekly.
 *
 * Both reads use one range, computed once from the answering host's head and
 * ending `SAFE_HEAD_LAG_BLOCKS` behind it. Letting each provider resolve its
 * own `latest` would compare two different questions and disagree most times
 * it ran — see payout-crosscheck.ts.
 *
 * The primary side walks PRODUCT_HEALTH_RPC_URL then PRODUCT_HEALTH_RPC_BACKUPS.
 * The host that returns a count is the one named on the panel. A cache created
 * before the source address arrived must not stay "never configured" forever,
 * so the cache is rebuilt when that flag flips.
 */
function payoutCrossCheck(input: {
  config: ProductHealthConfig;
  sourceAddress?: string;
  chainId?: number;
  fetchImpl: typeof fetch;
  nowMs: number;
}): CrossCheckView {
  const { config } = input;
  crossCheckLatest = {
    config,
    ...(input.sourceAddress ? { sourceAddress: input.sourceAddress } : {}),
    ...(input.chainId !== undefined ? { chainId: input.chainId } : {}),
    fetchImpl: input.fetchImpl,
  };
  const endpointsNow = rpcEndpointsOf(config);
  const configured = Boolean(
    config.payoutCrossCheckRpcUrl && endpointsNow.length > 0 && input.sourceAddress && config.usdcAddress,
  );
  const conflict = crossCheckEndpointConflict(endpointsNow, config.payoutCrossCheckRpcUrl);
  if (configured && conflict) return notIndependentView(conflict);
  if (!crossCheckCache || crossCheckConfigured !== configured) {
    crossCheckConfigured = configured;
    crossCheckCache = createCrossCheckCache({
      configured,
      run: async () => {
        const latest = crossCheckLatest;
        const current = latest?.config;
        const secondUrl = current?.payoutCrossCheckRpcUrl;
        const source = latest?.sourceAddress;
        const endpoints = current ? rpcEndpointsOf(current) : [];
        if (!current || !secondUrl || !source || !current.usdcAddress || endpoints.length === 0) {
          return { primary: null, secondary: null, secondaryReason: "cross-check lost its configuration between runs" };
        }
        const fetchImpl = fetchWithTimeout(latest.fetchImpl);
        const head = await readChainWithFailover({
          endpoints,
          read: async (url) => Number(BigInt(await ethRpc(url, "eth_blockNumber", [], fetchImpl))),
          reject: (block) => (Number.isFinite(block) && block > 0 ? null : "eth_blockNumber returned no head"),
        });
        if (!head.ok) {
          return { primary: null, secondary: null, primaryReason: head.detail };
        }
        const range = pinnedCompareRange({ latestBlock: head.attempt.value, lookbackBlocks: current.payoutLookbackBlocks });
        if (!range) return { primary: null, secondary: null, secondaryReason: "chain too short to compare behind the head" };
        const shared = {
          sourceAddress: source,
          usdcAddress: current.usdcAddress,
          usdcDecimals: current.usdcDecimals,
          lookbackBlocks: current.payoutLookbackBlocks,
          ...(latest.chainId !== undefined ? { expectedChainId: latest.chainId } : {}),
          range,
          fetchImpl,
        };
        const [primaryRead, secondary] = await Promise.all([
          readChainWithFailover({
            endpoints,
            read: (url) => readPayoutTransfers({ ...shared, rpcUrl: url }),
            reject: (read) => (read.count == null ? (read.reason ?? "no payout count") : null),
          }),
          readPayoutTransfers({ ...shared, rpcUrl: secondUrl }),
        ]);
        return {
          primary: primaryRead.ok
            ? { host: primaryRead.attempt.host, count: primaryRead.attempt.value.count }
            : null,
          secondary: { host: endpointHost(secondUrl) ?? "secondary", count: secondary.count },
          ...(primaryRead.ok ? { primaryUrl: primaryRead.attempt.url } : {}),
          secondaryUrl: secondUrl,
          ...(primaryRead.ok ? {} : { primaryReason: primaryRead.detail }),
          ...(secondary.reason ? { secondaryReason: secondary.reason } : {}),
          range,
        };
      },
      onError: () => {},
    });
  }
  crossCheckCache.maybeRefresh(input.nowMs);
  return crossCheckCache.read();
}

let receiptProbeCache: ReceiptProbeCache | null = null;
let receiptProbeLatest: { apiBaseUrl: string; fetchImpl: typeof fetch } | null = null;

/** Receipt signatures, on their own 30-minute cadence. The heartbeat never waits. */
function receiptSignatureReading(input: {
  apiBaseUrl?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
}): ProbeResult | null {
  // The health suite shares one process and one fetch mock. A live probe
  // started there would paint every later case. Production does not set
  // VITEST. Set RECEIPT_SIGNATURE_PROBE_IN_TEST=1 to force it inside tests.
  if (process.env.VITEST && process.env.RECEIPT_SIGNATURE_PROBE_IN_TEST !== "1") return null;
  const apiBaseUrl = receiptApiBase(input.apiBaseUrl);
  if (!apiBaseUrl) return { name: "receipt_signature", status: "degraded", detail: "not configured" };
  receiptProbeLatest = { apiBaseUrl, fetchImpl: input.fetchImpl };
  receiptProbeCache ??= createReceiptProbeCache({
    run: () => runReceiptSignatureProbe(receiptProbeLatest!),
  });
  receiptProbeCache.maybeRefresh(input.nowMs);
  const view = receiptProbeCache.read();
  return { name: "receipt_signature", status: view.status, detail: receiptProbeDetail(view, input.nowMs) };
}

/** Test seam: forget the singleton so each test starts from no snapshot. */
export function __resetGasAttributionForTests(): void {
  gasCache = null;
  gasSettledCount = null;
  crossCheckCache = null;
  crossCheckConfigured = null;
  crossCheckLatest = null;
  receiptProbeCache = null;
  receiptProbeLatest = null;
}

/** Who receives the protocol fee, according to the contract that charges it.
 *
 * Read from EscrowCore rather than /health.addresses.treasuryReserve — those are
 * the same account on mainnet today and the split would be silently wrong the
 * moment they are not.
 *
 * Returns null on any failure, so the caller reports "cannot separate fees"
 * rather than splitting on a guess.
 */
export async function readFeeRecipient(input: {
  rpcUrl?: string;
  escrowCore?: string;
  fetchImpl: typeof fetch;
}): Promise<string | null> {
  if (!input.rpcUrl || !input.escrowCore) return null;
  try {
    const raw = await ethRpc(
      input.rpcUrl,
      "eth_call",
      [{ to: input.escrowCore, data: TREASURY_ACCOUNT_SELECTOR }, "latest"],
      input.fetchImpl,
    );
    if (!raw || raw.length < 66) return null;
    const address = `0x${raw.slice(-40)}`;
    return /^0x0+$/.test(address) ? null : address;
  } catch {
    return null;
  }
}

function encodePositions(account: string, asset: string): string {
  const pad = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  return POSITIONS_SELECTOR + pad(account) + pad(asset);
}

/** Read the protocol-fee treasury's liquid USDC position (fees accrued). Best-effort:
 *  any failure returns undefined so the treasury probe still reports the rest. The
 *  address is derived from EscrowCore.treasuryAccount(), so it follows a contract
 *  cutover automatically. */
async function readProtocolRevenueUsdc(input: {
  rpcUrl: string;
  escrowCore?: string;
  agentAccountCore?: string;
  token?: string;
  usdcDecimals: number;
  fetchImpl: typeof fetch;
}): Promise<{ usdc: number; treasuryAccount: string } | undefined> {
  if (!input.escrowCore || !input.agentAccountCore || !input.token) return undefined;
  try {
    const rawTreasury = await ethRpc(
      input.rpcUrl,
      "eth_call",
      [{ to: input.escrowCore, data: TREASURY_ACCOUNT_SELECTOR }, "latest"],
      input.fetchImpl,
    );
    if (!rawTreasury || rawTreasury.length < 66) return undefined;
    const treasury = "0x" + rawTreasury.slice(-40);
    if (/^0x0+$/.test(treasury)) return undefined;
    const rawPos = await ethRpc(
      input.rpcUrl,
      "eth_call",
      [{ to: input.agentAccountCore, data: encodePositions(treasury, input.token) }, "latest"],
      input.fetchImpl,
    );
    if (!rawPos || rawPos.length < 2 + 64) return undefined;
    const liquid = BigInt("0x" + rawPos.replace(/^0x/, "").slice(0, 64));
    // The treasury account travels WITH the amount: it is the address the
    // position was read for, and returning it separately would invite pairing a
    // figure with an address that came from a different call.
    return { usdc: Number(liquid) / 10 ** input.usdcDecimals, treasuryAccount: treasury };
  } catch {
    return undefined;
  }
}

const NATIVE_GAS_SYMBOL_BY_CHAIN_ID = new Map<number, string>([
  [420420417, "PAS"],
  [420420419, "DOT"],
]);

function nativeGasSymbol(chainId: number | undefined): string {
  return chainId === undefined
    ? "native"
    : NATIVE_GAS_SYMBOL_BY_CHAIN_ID.get(chainId) ?? "native";
}

function rpcEndpointsOf(config: ProductHealthConfig): string[] {
  if (config.rpcEndpoints && config.rpcEndpoints.length > 0) return config.rpcEndpoints;
  return orderedRpcEndpoints(config.rpcUrl, config.rpcBackups ?? []);
}

/** Signer solvency: native wallet gas + the in-contract reward bank.
 *
 * USDC intentionally lives in AgentAccountCore.positions[signer][USDC].liquid
 * after funding. Reading ERC-20 balanceOf(signer) here alarms on the wrong
 * number: it stays zero while payouts are healthy and does not fall when the
 * reward bank drains. The product already exposes the authoritative position as
 * /health.rewardBank.liquid, shared with treasury_liquidity below.
 */
export async function probeSignerLiquidity(input: {
  rpcUrl?: string;
  /** Ordered list. When set, a failing host yields the next one, and the host that answered is named. */
  rpcEndpoints?: string[];
  signerAddress?: string;
  rewardBankLiquid?: number;
  minGasNative: number;
  minRewardBank: number;
  /** The chainId `/health` reports. When set, the RPC must agree before we trust
   *  any balance it returns (chain guard below). */
  expectedChainId?: number;
  fetchImpl: typeof fetch;
}): Promise<ProbeResult & { pools?: SolvencyPoolData[]; rpcOk?: boolean }> {
  const listed = (input.rpcEndpoints ?? []).map((url) => url.trim()).filter(Boolean);
  if (listed.length > 0) {
    let last: ProbeResult & { pools?: SolvencyPoolData[]; rpcOk?: boolean } | undefined;
    for (const url of listed) {
      const result = await probeSignerLiquidity({
        ...input,
        rpcUrl: url,
        rpcEndpoints: undefined,
        fetchImpl: fetchWithTimeout(input.fetchImpl),
      });
      if (result.rpcOk !== false) return result;
      last = result;
    }
    return last ?? {
      name: "signer_liquidity",
      status: "degraded",
      detail: "PRODUCT_HEALTH_RPC_URL not set (no built-in default outside testnet)",
    };
  }
  if (!input.rpcUrl || !input.signerAddress) {
    // Name the missing piece: at a network cutover this is the difference between
    // "monitor is fine" and "solvency has been unmonitored since the flip".
    return {
      name: "signer_liquidity",
      status: "degraded",
      detail: !input.rpcUrl
        ? "PRODUCT_HEALTH_RPC_URL not set (no built-in default outside testnet)"
        : "PRODUCT_HEALTH_SIGNER_ADDRESS not set",
    };
  }
  try {
    // CHAIN GUARD — mirrors chainBlockAge: never report a balance from an endpoint
    // that isn't on the product's chain. Without it, a leftover testnet endpoint
    // (a stale PRODUCT_HEALTH_RPC_BACKUPS entry, or a failover onto one) reads the
    // TESTNET signer and paints solvency GREEN while the mainnet signer is dry.
    // `rpcOk: false` also drives the failover loop, so a mismatched endpoint is
    // rotated past and ultimately escalated to a human rather than trusted.
    if (input.expectedChainId !== undefined) {
      const actualChainId = Number(BigInt(await ethRpc(input.rpcUrl, "eth_chainId", [], input.fetchImpl)));
      if (actualChainId !== input.expectedChainId) {
        return {
          name: "signer_liquidity",
          // Same escalation rule as chainHaltStatus: being blind on mainnet pages.
          status: MAINNET_CHAIN_IDS.has(input.expectedChainId) ? "red" : "degraded",
          detail: `RPC chain mismatch — endpoint is on chain ${actualChainId}, product is on ${input.expectedChainId}; balances NOT trusted`,
          rpcOk: false,
        };
      }
    }
    const gasWei = BigInt(await ethRpc(input.rpcUrl, "eth_getBalance", [input.signerAddress, "latest"], input.fetchImpl));
    const gasNative = Number(gasWei) / 1e18;
    const gasUnit = nativeGasSymbol(input.expectedChainId);
    const parts: string[] = [];
    let red = false;
    let degraded = false;

    const gasPart = `gas ${gasNative.toFixed(4)} ${gasUnit}`;
    if (input.minGasNative > 0 && gasNative < input.minGasNative) {
      red = true;
      parts.push(`${gasPart} < ${input.minGasNative}`);
    } else {
      parts.push(gasPart);
    }

    if (input.rewardBankLiquid === undefined) {
      degraded = true;
      parts.push("reward bank unreadable");
    } else {
      const rewardPart = `reward bank ${input.rewardBankLiquid.toFixed(2)} USDC`;
      if (input.minRewardBank > 0 && input.rewardBankLiquid < input.minRewardBank) {
        red = true;
        parts.push(`${rewardPart} < ${input.minRewardBank}`);
      } else {
        parts.push(rewardPart);
      }
    }

    const pools: SolvencyPoolData[] = [
      {
        key: "signer_gas",
        label: "Signer gas",
        amount: gasNative,
        unit: gasUnit,
        floor: input.minGasNative > 0 ? input.minGasNative : null,
        status: input.minGasNative > 0 && gasNative < input.minGasNative ? "red" : "ok",
        ...(input.signerAddress ? { address: input.signerAddress, addressLabel: "signer EOA" } : {}),
      },
    ];
    if (input.rewardBankLiquid !== undefined) {
      pools.push({
        key: "reward_bank",
        label: "Reward bank",
        amount: input.rewardBankLiquid,
        unit: "USDC",
        floor: input.minRewardBank > 0 ? input.minRewardBank : null,
        status: input.minRewardBank > 0 && input.rewardBankLiquid < input.minRewardBank ? "red" : "ok",
      });
    }

    const host = endpointHost(input.rpcUrl);
    return {
      name: "signer_liquidity",
      status: red ? "red" : degraded ? "degraded" : "ok",
      detail: host ? `${parts.join(", ")} · via ${host}` : parts.join(", "),
      pools,
      rpcOk: true,
    };
  } catch (err) {
    // The direct RPC read itself failed (timeout / 1006 / bad endpoint) — distinct
    // from a low balance. rpcOk:false is the auto-remediation failover signal.
    return {
      name: "signer_liquidity",
      status: "degraded",
      detail: `balance read failed: ${describeFeedError(err, input.rpcUrl)}`,
      rpcOk: false,
    };
  }
}

export interface PosterFeeAttribution {
  external: number;
  operatorSelfPaid: number;
  total: number;
  status: string;
}

export function posterFeeAttributionFromTransparency(snapshot: unknown): PosterFeeAttribution | undefined {
  if (!snapshot || typeof snapshot !== "object") return undefined;
  const root = snapshot as Record<string, unknown>;
  if (root.schemaVersion !== "averray.transparency.v1") return undefined;
  const flow = root.flow && typeof root.flow === "object" ? root.flow as Record<string, unknown> : {};
  const fees = flow.posterFeesAllTime && typeof flow.posterFeesAllTime === "object"
    ? flow.posterFeesAllTime as Record<string, unknown>
    : {};
  const read = (key: string): { value: number; status: string } | undefined => {
    const raw = fees[key];
    if (!raw || typeof raw !== "object") return undefined;
    const field = raw as Record<string, unknown>;
    if (field.value === null || field.value === undefined) return undefined;
    const value = Number(field.value);
    const status = typeof field.status === "string" ? field.status : "unknown";
    return Number.isFinite(value) && status !== "unknown" ? { value, status } : undefined;
  };
  const external = read("external");
  const operatorSelfPaid = read("operatorSelfPaid");
  const total = read("total");
  if (!external || !operatorSelfPaid || !total) return undefined;
  return {
    external: external.value,
    operatorSelfPaid: operatorSelfPaid.value,
    total: total.value,
    status: [external.status, operatorSelfPaid.status, total.status].every((status) => status === "fresh")
      ? "fresh"
      : "stale",
  };
}

export async function readPosterFeeAttribution(input: {
  baseUrl?: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<PosterFeeAttribution | undefined> {
  if (!input.baseUrl) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 5_000);
  try {
    const response = await input.fetchImpl(`${input.baseUrl.replace(/\/+$/u, "")}/transparency`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return posterFeeAttributionFromTransparency(await response.json());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Treasury / reward-pool headroom: USDC balanceOf(AAC / escrow / reserve) via direct
 *  RPC + the reward bank (rewardBank.liquid the product computes on /health). Floors
 *  page (red); escrow is informational (in-flight, fluctuates). Addresses absent (the
 *  product hasn't shipped them) or a read fails → degraded (never a page for our hiccup). */
export async function probeTreasuryLiquidity(input: {
  addresses?: { token?: string; agentAccountCore?: string; escrowCore?: string; treasuryReserve?: string };
  rewardBankLiquid?: number;
  usdcDecimals: number;
  minRewardBank: number;
  minTreasuryReserve: number;
  treasuryReserveZeroReason?: string;
  minAac: number;
  rpcUrl?: string;
  fetchImpl: typeof fetch;
  posterFeeAttribution?: PosterFeeAttribution;
}): Promise<ProbeResult & { pools?: SolvencyPoolData[] }> {
  const name = "treasury_liquidity";
  const a = input.addresses;
  if (!a || !a.token) return { name, status: "degraded", detail: "treasury addresses not exposed by /health yet" };
  if (!input.rpcUrl) return { name, status: "degraded", detail: "PRODUCT_HEALTH_RPC_URL not configured" };
  try {
    const usdcOf = async (addr?: string): Promise<number | undefined> => {
      if (!addr) return undefined;
      const raw = await ethRpc(input.rpcUrl!, "eth_call", [{ to: a.token, data: encodeBalanceOf(addr) }, "latest"], input.fetchImpl);
      return Number(BigInt(raw || "0x0")) / 10 ** input.usdcDecimals;
    };
    const [aac, escrow, reserve] = await Promise.all([
      usdcOf(a.agentAccountCore),
      usdcOf(a.escrowCore),
      usdcOf(a.treasuryReserve),
    ]);
    const parts: string[] = [];
    let red = false;
    let degraded = false;
    const withFloor = (label: string, val: number | undefined, floor: number): void => {
      if (val === undefined) return;
      const s = `${label} ${val.toFixed(2)}`;
      if (floor > 0 && val < floor) {
        red = true;
        parts.push(`${s} < ${floor}`);
      } else {
        parts.push(s);
      }
    };
    withFloor("reward", input.rewardBankLiquid, input.minRewardBank);
    if (input.minTreasuryReserve === 0) {
      if (input.treasuryReserveZeroReason) {
        if (reserve !== undefined) {
          parts.push(
            `reserve ${reserve.toFixed(2)} (intentionally unfunded: ${input.treasuryReserveZeroReason})`,
          );
        }
      } else {
        degraded = true;
        if (reserve !== undefined) {
          parts.push(`reserve ${reserve.toFixed(2)} (floor disabled without a declared reason)`);
        }
      }
    } else {
      withFloor("reserve", reserve, input.minTreasuryReserve);
    }
    withFloor("AAC", aac, input.minAac);
    if (escrow !== undefined) parts.push(`escrow ${escrow.toFixed(2)}`); // in-flight — informational, no floor

    const pools: SolvencyPoolData[] = [];
    const pool = (
      key: string,
      label: string,
      val: number | undefined,
      floor: number,
      note?: string,
      // The address whose balanceOf produced `val`. Omitted where the figure did
      // not come from a balance read — see the SolvencyPoolData doc.
      source?: { address?: string; addressLabel: string },
    ): void => {
      if (val === undefined) return;
      pools.push({
        key,
        label,
        amount: val,
        unit: "USDC",
        floor: floor > 0 ? floor : null,
        status: floor > 0 && val < floor ? "red" : "ok",
        ...(note ? { note } : {}),
        ...(source?.address ? { address: source.address, addressLabel: source.addressLabel } : {}),
      });
    };
    // NO ADDRESS on reward_bank, deliberately. Its figure comes from the
    // product's own /health.rewardBank.liquid, not from a balance read, so any
    // address here would claim a provenance the number does not have.
    pool("reward_bank", "Reward bank", input.rewardBankLiquid, input.minRewardBank);
    pool(
      "reserve",
      "Treasury reserve",
      reserve,
      input.minTreasuryReserve,
      input.minTreasuryReserve === 0
        ? input.treasuryReserveZeroReason
          ? `Intentionally unfunded: ${input.treasuryReserveZeroReason}`
          : "Floor disabled without a declared reason"
        : undefined,
      { ...(a.treasuryReserve ? { address: a.treasuryReserve } : {}), addressLabel: "treasury reserve" },
    );
    pool("aac", "Agent core", aac, input.minAac, undefined, {
      ...(a.agentAccountCore ? { address: a.agentAccountCore } : {}),
      addressLabel: "AgentAccountCore",
    });
    if (escrow !== undefined) {
      pools.push({
        key: "escrow",
        label: "Escrow (in-flight)",
        amount: escrow,
        unit: "USDC",
        status: "ok",
        informational: true,
        ...(a.escrowCore ? { address: a.escrowCore, addressLabel: "EscrowCore" } : {}),
      });
    }

    // Protocol revenue is the treasury AAC's liquid position: poster fees PLUS
    // retained gas. The public transparency read supplies the independently
    // classified poster-fee breakout; it never replaces this on-chain total.
    const protocolRevenue = await readProtocolRevenueUsdc({
      rpcUrl: input.rpcUrl,
      escrowCore: a.escrowCore,
      agentAccountCore: a.agentAccountCore,
      token: a.token,
      usdcDecimals: input.usdcDecimals,
      fetchImpl: input.fetchImpl,
    });
    if (protocolRevenue !== undefined) {
      pools.push({
        key: "protocol_revenue",
        label: "Protocol revenue — poster fees + gas retention",
        amount: protocolRevenue.usdc,
        unit: "USDC",
        status: "ok",
        informational: true,
        note: input.posterFeeAttribution
          ? `external poster fees: ${input.posterFeeAttribution.external.toFixed(2)} USDC · ` +
            `of which operator-self-paid: ${input.posterFeeAttribution.operatorSelfPaid.toFixed(2)} USDC` +
            `${input.posterFeeAttribution.status === "fresh" ? "" : ` (${input.posterFeeAttribution.status})`}`
          : "of which operator-self-paid: attribution unavailable — total still includes poster fees + gas retention",
        address: protocolRevenue.treasuryAccount,
        addressLabel: "treasury multisig",
      });
      parts.push(`revenue ${protocolRevenue.usdc.toFixed(2)}`);
    }

    if (parts.length === 0) return { name, status: "degraded", detail: "no treasury balances readable" };
    return { name, status: red ? "red" : degraded ? "degraded" : "ok", detail: parts.join(", "), pools };
  } catch (err) {
    return { name, status: "degraded", detail: `treasury read failed: ${errMsg(err)}` };
  }
}

// ── Collector: one /health fetch (api + chain) + the direct-RPC balance probe ──

// ── Structured "snapshot" blocks the Ops board consumes forward-compat ──
// Each is emitted only when its data is actually available: signer solvency is
// always readable via direct RPC; treasury pools + settlement flow arrive when
// the product /health exposes addresses + settlement (until then the frontend
// shows honest awaiting-data, never a fabricated zero).

export interface SolvencyPoolData {
  key: string;
  label: string;
  amount: number | null;
  unit: string;
  floor?: number | null;
  status: ProbeStatus;
  informational?: boolean;
  /** Operator-declared context for a deliberately unfloored pool. */
  note?: string;
  /** The on-chain address this amount was READ FROM. Present only when the
   *  number came from a balance of that exact address — never a plausible
   *  address attached for decoration. A pool whose figure comes from elsewhere
   *  (the product's own /health, say) carries no address at all, because
   *  showing one would claim a provenance the reading does not have. */
  address?: string;
  /** What that address IS, so the hex is legible without a block explorer. */
  addressLabel?: string;
  /** The SAME account in SS58, for Substrate wallets. Derived, not read — see
   *  hub-address.ts for why that derivation is safe and how it was verified. */
  addressSs58?: string;
}
export interface SolvencySnapshotData {
  pools: SolvencyPoolData[];
  runwayNote?: string | null;
  /** Per-pool time-to-floor projection — drives the pre-floor ops suggestion. */
  runway?: LiquidityRunwayPool[];
}
export interface MoneyPathData {
  claimed24h?: number | null;
  submitted24h?: number | null;
  claimedNotSubmitted?: number | null;
  submittedNotSettled?: number | null;
  settled24h?: number | null;
  paidSettled24h?: number | null;
  zeroPaySettled24h?: number | null;
  stuck?: number | null;
  failed24h?: number | null;
  /** Served by /health. A merge wait is normal; it is not a stuck settlement. */
  waitingForMerge?: number | null;
  awaitingHumanReview?: number | null;
  overdueReview?: number | null;
  /** Session ids from warning github_pr_review_overdue, when the backend sent them. */
  overdueReviewIds?: string[] | null;
  /** Thresholds the panel uses, so it does not hardcode the probe's red lines. */
  maxStuck?: number | null;
  maxFailed24h?: number | null;
  maxOverdueReview?: number | null;
  asOf?: number | null;
  /** Independent on-chain proof that the settled jobs actually PAID. */
  payout?: PayoutEvidence;
}

/**
 * Evidence that rewards were actually PAID, not merely marked settled.
 *
 * `paidSettled24h` is the product ledger's count of terminal sessions expected
 * to pay. That is not proof any money moved. This reads settlement logs straight
 * off the chain, so the two numbers come from independent sources, and THE
 * DISCREPANCY IS THE SIGNAL. `zeroPaySettled24h` is carried alongside for
 * visibility and never enters the subtraction.
 *
 * `confirmedCount: null` means UNVERIFIED (disabled, unconfigured, or the log
 * read failed). It never falls back to inferring payment from job state.
 */
export interface PayoutEvidence {
  status: "confirmed" | "shortfall" | "unverified";
  detail: string;
  /** Transfers observed on-chain in the window; null = unverified. */
  confirmedCount: number | null;
  /** Summed USDC actually transferred; null = unverified. */
  confirmedUsdc: number | null;
  /** The product's payout-expected settled count, for the comparison. */
  settledCount: number | null;
  /** Deliberate zero-pay terminals; displayed but never subtracted from proof. */
  zeroPayCount?: number | null;
  /** Blocks scanned. The window is approximate — the verdict allows for it. */
  windowBlocks: number | null;
  /** Does the block window actually span what it is compared against? */
  window?: WindowFit;
  /**
   * Confirmed payouts sliced into hours, built from the SAME logs as
   * `confirmedCount` — the independent read, not the product's ledger.
   *
   * A string instead is the reason there is no row. Absent entirely on an
   * older payload. Neither is an empty chart: a row of flat zeroes drawn
   * because the instrument could not slice is indistinguishable from a day on
   * which nothing paid out.
   */
  byHour?: PayoutHistogram | { reason: string };
  /**
   * WHICH endpoint served this proof, and at what height.
   *
   * "Independent on-chain proof" has meant "whatever RPC the monitor was
   * pointed at". One week produced three separate endpoint-lens surprises, so
   * the panel names its source rather than implying the chain speaks with one
   * voice. Host only — provider URLs carry API keys.
   */
  endpoint?: { host: string | null; block: number | null };
  /** Whether a SECOND provider agrees. Never absent — see payout-crosscheck. */
  crossCheck?: CrossCheckView;
  /**
   * Protocol-fee credits in the SAME window — settlements whose recipient was
   * the fee treasury, and the reason `confirmedCount` is not simply every
   * settlement found on chain.
   *
   * Surfaced so a reader can SEE the split that produced the payout count
   * instead of having to trust it. Excluding fees silently changes a number the
   * operator has been reading for weeks, with nothing on screen to explain why —
   * and an unexplained change in a money figure is its own kind of dishonesty.
   *
   * null means fees could not be told apart (no readable fee recipient), NOT
   * that none were taken.
   */
  feeCount?: number | null;
  feeUsdc?: number | null;
  /** False → `confirmedCount` may still include fees. Stated, never implied. */
  feesSeparated?: boolean;
}

/**
 * Attach the fee split to the verdict.
 *
 * A named seam rather than an inline spread, because the first version of this
 * change computed the split correctly and then dropped it: the payload shipped
 * with no fee fields at all, and the whole suite stayed green because nothing
 * asserted the assembly. A separate function is a thing a test can hold.
 *
 * Carried ALONGSIDE the verdict, never into it: fees do not change whether
 * payouts reconcile, they explain which settlements were counted.
 */
export function withFeeSplit(
  evidence: PayoutEvidence,
  read: {
    feeCount: number | null;
    feeUsdc: number | null;
    feesSeparated: boolean;
    payoutBlocks?: number[];
    latestBlock?: number | null;
    fromBlock?: number | null;
  },
  blockSeconds?: number | null,
  provenance?: { host: string | null; crossCheck: CrossCheckView },
): PayoutEvidence {
  return {
    ...evidence,
    feeCount: read.feeCount,
    feeUsdc: read.feeUsdc,
    feesSeparated: read.feesSeparated,
    byHour: sliceIntoHours(read, blockSeconds ?? null),
    ...(provenance
      ? {
          endpoint: { host: provenance.host, block: read.latestBlock ?? null },
          crossCheck: provenance.crossCheck,
        }
      : {}),
  };
}

/**
 * The hourly row, or the reason there isn't one.
 *
 * Attached through `withFeeSplit` rather than beside it on purpose: this seam
 * exists BECAUSE an inline spread once silently dropped the fee fields, and a
 * second assignment beside it would recreate exactly that hazard. One place
 * where chain detail joins the verdict.
 */
function sliceIntoHours(
  read: { payoutBlocks?: number[]; latestBlock?: number | null; fromBlock?: number | null },
  blockSeconds: number | null,
): PayoutHistogram | { reason: string } {
  if (read.latestBlock == null || read.fromBlock == null) {
    return { reason: "no block range was read" };
  }
  const result = bucketPayoutsByHour({
    blocks: read.payoutBlocks ?? [],
    latestBlock: read.latestBlock,
    fromBlock: read.fromBlock,
    blockSeconds,
  });
  return isHistogramUnavailable(result) ? { reason: result.reason } : result;
}

/**
 * Whether the configured block lookback really covers the period it is being
 * compared to — checked against MEASURED block time, not an assumed one.
 *
 * This exists because the assumption was wrong in production: the lookback was
 * sized "~24h at 6s/block" on a chain that runs at ~2.1s, so it spanned 8h26m
 * and made a fully-paying system look like it had 12 unaccounted payouts.
 * Nobody had measured the chain.
 */
export interface WindowFit {
  status: "ok" | "suspect" | "unknown";
  detail: string;
  /** Measured seconds per block; null when the chain could not be sampled. */
  blockSeconds: number | null;
  /** Hours the configured lookback actually spans at that rate. */
  spanHours: number | null;
}

/** Structured reading behind the chain_height probe — drives the board's block
 *  ticker (TopStrip, beside the clock). Emitted only when the product /health
 *  reported a real height this cycle; absent otherwise, so the ticker renders
 *  awaiting-data instead of a number nobody observed. */
export interface ChainTickData {
  /** Block height as reported by the product's /health this cycle. */
  height: number;
  /** Epoch ms when this cycle observed that height (server clock). */
  observedAtMs: number;
  /** Age (s) of the latest block per the chain-matched RPC at observation;
   *  null = RPC absent/mismatched (UI falls back to lastAdvanceAtMs). */
  blockAgeSec?: number | null;
  /** Epoch ms when the cross-poll tracker last saw the height advance. */
  lastAdvanceAtMs?: number | null;
  /** The chain_height probe's freshness window (s). The UI's stale threshold
   *  reads this so producer config stays the single authority. */
  freshSeconds?: number;
}

export interface ProductHealthSnapshotBlocks {
  /**
   * External-job funnel counts, structured.
   *
   * The probe's prose detail is for humans; these are the numbers the board
   * needs to surface the dispute countdown without parsing its own sentence
   * back. `rejected_window_running` is the one that matters: a bond is being
   * lost to inaction while it is non-zero.
   */
  /**
   * How long jobs take, split by who posted them.
   *
   * Blended it would be meaningless: pipeline work auto-verifies in seconds
   * while external bounties wait on a human for hours, so one median would move
   * with the MIX rather than with either population's speed. The split is also
   * the demand-mix answer — how much of this volume is real posters.
   */
  lifecycle?: LifecycleSummary;
  externalFunnel?: {
    buckets: Record<FunnelBucket, BucketSummary>;
    /** The dispute window in force, as read from chain. Null when unreadable. */
    disputeWindowSeconds: number | null;
  };
  chainId?: number | null;
  /**
   * The MONITOR's own version. Deliberately NOT a probe: a stale monitor is not
   * a degraded product, and folding it into the probe list would flip the board
   * (and the phone headline) to degraded over a fact about ourselves.
   */
  self?: SelfFreshness;
  network?: "testnet" | "mainnet" | "unknown";
  chain?: ChainTickData;
  solvency?: SolvencySnapshotData;
  flow?: MoneyPathData;
  /**
   * Gas attribution, when it is readable.
   *
   * Spread onto the payload since #672 but never declared here, so nothing
   * in-process could consume it — the runway had no way to reach the one
   * measurement of actual consumption on the board and fell back to fitting a
   * slope through balances. Declared now because the projection reads it.
   */
  gas?: GasSpendSnapshot | GasUnreadable | GasInProgress | GasDisabled;
  /**
   * The Bank lane, or the reason it cannot be shown.
   *
   * Absent entirely when no feed URL is configured: a lane nobody wired must
   * not produce a line complaining about itself. `unavailable` only ever means
   * a CONFIGURED feed that failed, which is worth saying out loud.
   */
  bank?: BankBlock;
  /**
   * Attributed reward-bank moves. Absent only on snapshots from a monitor that
   * predates the read. `unavailable` is the sentinel `not reported`, never an
   * empty list standing in for a failed read.
   */
  bankMoves?: BankMovesReading;
  /**
   * Public MCP-front-door arrivals, or the explicit reason the feed could not
   * be read. The heartbeat always supplies one side; optional only for stored
   * snapshots and older monitor builds.
   */
  arrivals?: ArrivalsBlock;
  /** Bank-pillar depositor pool, explicit even when its platform endpoint is unavailable. */
  depositPool?: DepositPoolBlock;
  /** Served GitHub author warning and, when present, the admin authors block. */
  githubAuthors?: GithubAuthorsSurface;
  /** Operator arrival-alert poll. Counts stay null until a read succeeds. */
  arrivalAlerts?: ArrivalAlertsBoardStatus;
}

export interface BankBlock {
  lane?: BankLaneView;
  unavailable?: string;
}

function resolveProductHealthNetwork(chainId: number | undefined): "testnet" | "mainnet" | "unknown" {
  if (chainId === undefined) return "unknown";
  return MAINNET_CHAIN_IDS.has(chainId) ? "mainnet" : "testnet";
}

function parseHealthAsOf(asOf: string | undefined): number | null {
  if (!asOf) return null;
  const t = Date.parse(asOf);
  return Number.isNaN(t) ? null : t;
}

export interface ProductHealthCollection {
  probes: ProbeResult[];
  /** Updated block-advance tracker — the caller persists it across ticks. */
  chainAdvance: ChainAdvance;
  /** Updated /health transport-failure run; undefined once a read succeeds.
   *  The caller persists it across ticks, same contract as `chainAdvance`. */
  transportRun?: TransportFailureRun;
  /** Structured blocks for the Ops board (chain id / network / solvency / flow). */
  snapshot: ProductHealthSnapshotBlocks;
  /** GET /health round-trip latency (ms) — the caller records it on the history entry. */
  latencyMs?: number;
  /** Did the direct read RPC respond this cycle? true/false/undefined(=can't judge).
   *  The auto-remediation failover signal. */
  rpcOk?: boolean;
}

/** Absolute age (seconds) of the chain's latest block via the direct RPC — but
 *  ONLY when that RPC reports the SAME chainId `/health` does, so a retarget-stale
 *  endpoint can't false-halt on the wrong chain. undefined = no RPC / chain mismatch
 *  / read error → the caller falls back to the cross-poll block-advance tracker. */
export async function chainBlockAge(input: {
  rpcUrl?: string;
  expectedChainId?: number;
  nowMs: number;
  fetchImpl: typeof fetch;
}): Promise<number | undefined> {
  if (!input.rpcUrl) return undefined;
  try {
    const cid = Number(BigInt(await ethRpc(input.rpcUrl, "eth_chainId", [], input.fetchImpl)));
    if (input.expectedChainId !== undefined && cid !== input.expectedChainId) return undefined;
    const block = (await ethRpcRaw(input.rpcUrl, "eth_getBlockByNumber", ["latest", false], input.fetchImpl)) as
      | { timestamp?: string }
      | null;
    if (!block || typeof block.timestamp !== "string") return undefined;
    return Math.max(0, Math.floor(input.nowMs / 1000) - Number(BigInt(block.timestamp)));
  } catch {
    return undefined;
  }
}

export async function collectProductHealthProbes(
  config: ProductHealthConfig,
  fetchImpl: typeof fetch = fetch,
  chainCtx: {
    advance?: ChainAdvance;
    nowMs: number;
    previousSubmittedNotSettled?: number | null;
    /** Previous cycle's /health transport-failure run, for the retry hold. */
    transportRun?: TransportFailureRun;
    /** Per-probe ceiling. Defaults to 20s so a promise that never settles cannot freeze the tick. */
    deadlineMs?: number;
    pending?: ProbePending;
    log?: ProbeLog;
    /** Test seam. Production uses the TLS reader, which settles on its own timer. */
    readCert?: CertReader;
  } = { nowMs: 0 },
): Promise<ProductHealthCollection> {
  const deadlineMs = chainCtx.deadlineMs ?? PROBE_DEADLINE_MS;
  const bound = <T>(name: string, run: () => Promise<T>, onTimeout: (detail: string) => T): Promise<T> =>
    runWithDeadline({
      name,
      run,
      onTimeout,
      deadlineMs,
      ...(chainCtx.pending ? { pending: chainCtx.pending } : {}),
      ...(chainCtx.log ? { log: chainCtx.log } : {}),
    });
  // Wave 1 runs with /health. None of these read the health body.
  // block_seconds is here for the same reason: it only needs the RPC.
  // Worst case is one deadline, not one per step.
  const certHosts = config.certHosts ?? [];
  const jwtEnvKeys = config.expiryJwtEnvKeys ?? [];
  const [h, bankRead, selfFreshness, posterFeeAttribution, credentialExpiries, blockSeconds] = await Promise.all([
    bound(
      "product_api",
      () => fetchProductHealth({
        baseUrl: config.apiBaseUrl,
        healthPath: config.apiHealthPath,
        fetchImpl,
      }),
      (detail) => ({
        // A hang is a transport fault. deriveProductApiProbe counts it with
        // every other unreachable read and reds on the third consecutive one.
        configured: Boolean(config.apiBaseUrl),
        reachable: false,
        httpOk: false,
        status: 0,
        url: config.apiBaseUrl ? joinUrl(config.apiBaseUrl, config.apiHealthPath) : "",
        error: detail,
        transport: { kind: "timeout" as const, code: "ETIMEDOUT", message: detail },
        latencyMs: deadlineMs,
      }),
    ),
    bound(
      "bank_feed",
      () => readBankFeed({ url: config.bankFeedUrl, fetchImpl }),
      (detail) => ({ reason: detail }),
    ),
    bound(
      "self_freshness",
      () => deriveSelfFreshnessProbe({
        ...(config.selfRepo ? { repo: config.selfRepo } : {}),
        ...(config.selfSha ? { runningSha: config.selfSha } : {}),
        ...(config.selfDirty ? { dirty: true } : {}),
        ...(config.selfGithubToken ? { token: config.selfGithubToken } : {}),
        ...(config.githubApiBaseUrl ? { baseUrl: config.githubApiBaseUrl } : {}),
        nowMs: chainCtx.nowMs,
        fetchImpl,
      }),
      (detail) => ({
        selfFreshness: decideSelfFreshness({
          runningSha: config.selfSha ?? null,
          compare: null,
          unknownReason: detail,
          nowMs: chainCtx.nowMs,
        }),
      }),
    ),
    bound(
      "poster_fee_attribution",
      () => readPosterFeeAttribution({ baseUrl: config.apiBaseUrl, fetchImpl }),
      () => undefined,
    ),
    certHosts.length > 0 || jwtEnvKeys.length > 0
      ? bound(
          "credential_expiry",
          () => collectCredentialExpiries({
            certHosts,
            env: process.env,
            jwtEnvKeys,
            readCert: chainCtx.readCert ?? tlsCertReader(),
          }),
          () => null,
        )
      : Promise.resolve(null),
    config.payoutEvidenceEnabled
      ? bound(
          "block_seconds",
          () => measureBlockSeconds({ rpcUrl: config.rpcUrl, sampleBlocks: PAYOUT_BLOCK_TIME_SAMPLE, fetchImpl }),
          () => null,
        )
      : Promise.resolve(null),
  ]);
  // Advance (or clear) the consecutive-failure run BEFORE the probes derive, so
  // product_api sees this cycle counted. A successful read clears it outright.
  const transportRun = trackTransportFailure(chainCtx.transportRun, transportFaultOf(h));
  const chainId = h.body?.auth?.chainId;
  const rewardBankLiquid = pickNum(h.body?.rewardBank?.liquid);
  const block = pickNum(h.body?.components?.blockchain?.blockNumber);
  const chainAdvance = trackChainAdvance(chainCtx.advance, block, chainCtx.nowMs);
  // Absolute block age from the (chain-matched) settlement RPC — no startup blind
  // window; falls back to the cross-poll tracker when the RPC is absent/mismatched.
  // Wave 2. Needs the /health body. poster-fee attribution and block_seconds
  // already finished in wave 1. fee_recipient is here because payout and
  // job_lifecycle (wave 3) need it. The other reads in this wave do not.
  const [blockAgeSec, signer, treasury, externalFunnel, feeRecipient] = await Promise.all([
    bound(
      "chain_block_age",
      () => chainBlockAge({
        rpcUrl: config.rpcUrl,
        expectedChainId: chainId,
        nowMs: chainCtx.nowMs,
        fetchImpl,
      }),
      () => undefined,
    ),
    bound(
      "signer_liquidity",
      () => probeSignerLiquidity({
        rpcUrl: config.rpcUrl,
        rpcEndpoints: rpcEndpointsOf(config),
        signerAddress: config.signerAddress,
        rewardBankLiquid,
        minGasNative: config.minGasNative,
        minRewardBank: config.minRewardBank,
        expectedChainId: chainId,
        fetchImpl,
      }),
      (detail) => ({ name: "signer_liquidity", status: "degraded" as const, detail }),
    ),
    bound(
      "treasury_liquidity",
      () => probeTreasuryLiquidity({
        addresses: h.body?.addresses,
        rewardBankLiquid,
        usdcDecimals: config.usdcDecimals,
        minRewardBank: config.minRewardBank,
        minTreasuryReserve: config.minTreasuryReserve,
        treasuryReserveZeroReason: config.treasuryReserveZeroReason,
        minAac: config.minAac,
        rpcUrl: config.rpcUrl,
        fetchImpl,
        ...(posterFeeAttribution ? { posterFeeAttribution } : {}),
      }),
      (detail) => ({ name: "treasury_liquidity", status: "degraded" as const, detail }),
    ),
    bound(
      "external_funnel",
      () => probeExternalFunnel({
        ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
        ...(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {}),
        ...(h.body?.addresses?.escrowCore ? { escrowCore: h.body.addresses.escrowCore } : {}),
        ...(config.escrowRejectedAtWord !== undefined ? { rejectedAtWord: config.escrowRejectedAtWord } : {}),
        nowMs: chainCtx.nowMs,
        haltStatus: chainHaltStatus(chainId, config.haltSeverity),
        fetchImpl,
      }),
      (detail) => decideExternalFunnel({
        rows: null,
        disputeWindowSeconds: null,
        nowMs: chainCtx.nowMs,
        haltStatus: chainHaltStatus(chainId, config.haltSeverity),
        fetchError: detail,
      }),
    ),
    config.payoutEvidenceEnabled
      ? bound(
          "fee_recipient",
          () => readFeeRecipient({
            rpcUrl: config.rpcUrl,
            escrowCore: h.body?.addresses?.escrowCore,
            fetchImpl,
          }),
          () => null,
        )
      : Promise.resolve(null),
  ]);
  const staleness = {
    staticForMs: chainCtx.nowMs - chainAdvance.lastAdvanceAtMs,
    maxStaleSeconds: config.chainMaxStaleSeconds,
    haltStatus: chainHaltStatus(chainId, config.haltSeverity),
    blockAgeSec,
  };
  // signer_liquidity and treasury_liquidity intentionally share the same
  // /health reward-bank position. Keep one board row while retaining both
  // independently actionable probes. The direct /health row is added last so
  // RPC-only gas/treasury failures cannot erase reward-bank data the product
  // already supplied; absent /health data still remains honestly absent.
  const rewardBankPool: SolvencyPoolData[] =
    rewardBankLiquid === undefined
      ? []
      : [
          {
            key: "reward_bank",
            label: "Reward bank",
            amount: rewardBankLiquid,
            unit: "USDC",
            floor: config.minRewardBank > 0 ? config.minRewardBank : null,
            status:
              config.minRewardBank > 0 && rewardBankLiquid < config.minRewardBank ? "red" : "ok",
          },
        ];
  // Every address gets its SS58 twin here rather than at each construction
  // site: one derivation, no chance of a pool shipping an EVM address without
  // the form a Substrate wallet can actually accept.
  const withSs58 = (pool: SolvencyPoolData): SolvencyPoolData => {
    if (!pool.address) return pool;
    const ss58 = h160ToSs58(pool.address);
    return ss58 ? { ...pool, addressSs58: ss58 } : pool;
  };
  const solvencyPools = [
    ...new Map(
      [...(signer.pools ?? []), ...(treasury.pools ?? []), ...rewardBankPool].map((pool) => [
        pool.key,
        pool,
      ]),
    ).values(),
  ].map(withSs58);
  const settlement = h.body?.settlement;
  // Independent proof that the settled jobs actually PAID. Opt-in: the log read
  // is rate-limit sensitive, so while it's off the block stays honestly
  // "unverified" rather than reporting a zero that would read as nothing-paid.
  // Ask the contract who receives its fee, so fee credits can be told apart
  // from payouts. Both are the SAME event; only the recipient differs.
  // Wave 3. payout_transfers and job_lifecycle both need the fee recipient and
  // the measured block time from wave 2. They do not need each other.
  const lookback = resolvePayoutLookback({
    blockSeconds,
    maxBlocks: config.payoutLookbackBlocks,
    targetHours: PAYOUT_COMPARISON_HOURS,
  });
  // Named once: the cross-check must read the SAME contract, and a second
  // inline copy of this expression is how the two silently drift apart.
  const payoutSource = config.payoutSourceAddress || h.body?.addresses?.agentAccountCore;
  const [payoutRead, lifecycleRead] = await Promise.all([
    config.payoutEvidenceEnabled
      ? bound("payout_transfers", () => readPayoutTransfers({
          rpcUrl: config.rpcUrl,
          // USDC leaves AgentAccountCore, not the signer EOA — the reward bank is
          // an in-contract position and the signer only sends the tx (#558).
          sourceAddress: payoutSource,
          usdcAddress: config.usdcAddress,
          usdcDecimals: config.usdcDecimals,
          lookbackBlocks: lookback.blocks,
          expectedChainId: chainId,
          ...(feeRecipient ? { feeRecipientAddress: feeRecipient } : {}),
          fetchImpl,
        }), (detail) => noPayoutRead(detail))
      : Promise.resolve(noPayoutRead("payout evidence off (set PRODUCT_HEALTH_PAYOUT_EVIDENCE_ENABLED=true)")),
    bound(
      "job_lifecycle",
      () => readJobLifecycle({
        rpcUrl: config.rpcUrl,
        escrowCore: h.body?.addresses?.escrowCore,
        agentAccountCore: h.body?.addresses?.agentAccountCore,
        ...(feeRecipient ? { feeRecipient } : {}),
        lookbackBlocks: lookback.blocks,
        fetchImpl,
      }),
      (detail) => ({ jobs: [], unmeasurable: 0, reason: detail }),
    ),
  ]);
  // Check the INSTRUMENT against the chain, not against an assumption. The
  // lookback is compared to settled24h, so it has to actually span 24h at the
  // chain's real block time — an assumed one has already been wrong in prod.
  // Checks the window we ACTUALLY scanned, not the ceiling. Sizing it from the
  // measurement should make this read "ok" — and when it does not, the ceiling
  // is binding and the window is genuinely short, which is worth saying.
  const windowFit = config.payoutEvidenceEnabled
    ? decideWindowFit({
        blockSeconds,
        lookbackBlocks: lookback.blocks,
        targetHours: PAYOUT_COMPARISON_HOURS,
      })
    : undefined;
  const payout = withFeeSplit(
    decidePayoutEvidence({
      confirmedCount: payoutRead.count,
      confirmedUsdc: payoutRead.usdc,
      settledCount: settlement?.paidSettled24h ?? null,
      zeroPayCount: settlement?.zeroPaySettled24h ?? null,
      windowBlocks: payoutRead.windowBlocks,
      tolerance: config.payoutTolerance,
      ...(payoutRead.reason ? { unverifiedReason: payoutRead.reason } : {}),
      ...(windowFit ? { window: windowFit } : {}),
    }),
    payoutRead,
    blockSeconds,
    {
      host: endpointHost(config.rpcUrl),
      crossCheck: payoutCrossCheck({
        config,
        ...(payoutSource ? { sourceAddress: payoutSource } : {}),
        ...(chainId !== undefined ? { chainId } : {}),
        fetchImpl,
        nowMs: chainCtx.nowMs,
      }),
    },
  );
  const signerCredentials = describeSignerCredentials({
    credentials: h.body?.serviceHealth?.components?.credentials,
    nowMs: chainCtx.nowMs,
  });
  const tlsCredentialProbe = credentialExpiries
    ? credentialExpiryProbe({ credentials: credentialExpiries, nowMs: chainCtx.nowMs })
    : null;
  const credentialReading = mergeCredentialReadings(tlsCredentialProbe, signerCredentials);
  const credentialProbe = credentialReading
    ? { name: "credential_expiry" as const, status: credentialReading.status, detail: credentialReading.detail }
    : null;

  const bank: BankBlock | undefined = bankRead.feed
    ? // A switched-off feed is a VALID payload full of read errors, shaped
      // exactly like four broken instruments. Rendered as a lane it lit BANK
      // amber for a feature nobody had enabled — so it collapses to the same
      // one quiet line an absent feed gets, with its own sentence.
      bankFeedIsDisabled(bankRead.feed)
      ? { unavailable: BANK_FEED_DISABLED }
      : { lane: bankLaneView({ feed: bankRead.feed, nowMs: chainCtx.nowMs }) ?? undefined }
    : bankRead.reason
      ? { unavailable: bankRead.reason }
      : undefined; // not configured — no lane at all, and no complaint

  const githubAuthors = githubAuthorSurface({ warnings: h.body?.warnings });
  const snapshot: ProductHealthSnapshotBlocks = {
    chainId: chainId ?? null,
    ...(githubAuthors.warning || githubAuthors.block ? { githubAuthors } : {}),
    ...(selfFreshness.selfFreshness ? { self: selfFreshness.selfFreshness } : {}),
    network: resolveProductHealthNetwork(chainId),
    ...(bank ? { bank } : {}),
    // Block ticker data — same values the chain_height probe judged this cycle,
    // structured instead of embedded in the detail string. Only emitted when a
    // real height was observed (never a placeholder number).
    ...(block !== undefined && block > 0
      ? {
          chain: {
            height: block,
            observedAtMs: chainCtx.nowMs,
            blockAgeSec: blockAgeSec ?? null,
            lastAdvanceAtMs: chainAdvance.lastAdvanceAtMs,
            freshSeconds: config.chainMaxStaleSeconds,
          },
        }
      : {}),
    ...(solvencyPools.length ? { solvency: { pools: solvencyPools } } : {}),
    // The external funnel's STRUCTURED counts, not just its prose detail.
    //
    // probeExternalFunnel already computes buckets with the soonest deadline and
    // the job id driving it; only `probe` was being emitted, so the one clock on
    // the board where inaction costs money reached the screen as a sentence to
    // be parsed. Emitting the numbers lets the board show the countdown without
    // reading its own prose back.
    ...(() => {
      if (lifecycleRead.reason) return {};
      const summary = summarizeLifecycle({
        jobs: lifecycleRead.jobs,
        blockSeconds,
        unmeasurable: lifecycleRead.unmeasurable,
      });
      return summary ? { lifecycle: summary } : {};
    })(),
    externalFunnel: {
      buckets: externalFunnel.buckets,
      disputeWindowSeconds: externalFunnel.disputeWindowSeconds,
    },
    // Gas attribution: what the burn went ON. Read on its OWN cadence — a pass
    // is ~174 RPC calls, far too heavy for the heartbeat — so this returns the
    // last snapshot immediately and refreshes in the background. Absent until
    // the first read succeeds; absent is not zero.
    ...(() => {
      const gas = gasAttribution({
        config,
        settledCount: settlement?.settled24h ?? null,
        escrowCore: h.body?.addresses?.escrowCore,
        agentAccountCore: h.body?.addresses?.agentAccountCore,
        fetchImpl,
        nowMs: Date.now(),
      });
      return gas ? { gas } : {};
    })(),
    ...(settlement
      ? {
          flow: {
            claimed24h: settlement.claimed24h ?? null,
            submitted24h: settlement.submitted24h ?? null,
            claimedNotSubmitted: settlement.claimedNotSubmitted ?? null,
            submittedNotSettled: settlement.submittedNotSettled ?? null,
            settled24h: settlement.settled24h ?? null,
            paidSettled24h: settlement.paidSettled24h ?? null,
            zeroPaySettled24h: settlement.zeroPaySettled24h ?? null,
            stuck: settlement.stuck ?? null,
            failed24h: settlement.failed24h ?? null,
            waitingForMerge: settlement.waitingForMerge ?? null,
            awaitingHumanReview: settlement.awaitingHumanReview ?? null,
            overdueReview: settlement.overdueReview ?? null,
            overdueReviewIds: overdueSessionIds(h.body?.warnings),
            maxStuck: config.maxStuck,
            maxFailed24h: config.maxFailed24h,
            maxOverdueReview: config.maxOverdueReview,
            asOf: parseHealthAsOf(settlement.asOf),
            payout,
          },
        }
      : {}),
  };

  return {
    probes: [
      deriveProductApiProbe(h, {
        ...(transportRun ? { transportRun } : {}),
        transportThreshold: config.transportFailThreshold,
      }),
      deriveChainProbe(h, staleness),
      signer,
      deriveCapabilityProbe(h, {
        requiredCapabilities: config.requiredCapabilities,
        expectedWarnings: config.expectedWarnings,
      }),
      deriveLatencyProbe(h, { warnMs: config.latencyWarnMs, redMs: config.latencyRedMs }),
      // The pillar nobody was watching. A full disk is a CORRELATED failure —
      // it takes the monitor, the money board and the alert path together, so
      // the thing meant to warn you dies with the thing it watches.
      decideDiskHeadroom({
        usage: readDiskUsage(config.diskPath),
        minFreeGb: config.minDiskFreeGb,
        warnFreeGb: config.warnDiskFreeGb,
      }),
      // A credential that expires on a Thursday is an outage scheduled in
      // advance, and no other probe would see it coming: chain, money, API and
      // self-freshness all read green right up to the moment it lapses.
      ...(credentialProbe ? [credentialProbe] : []),
      deriveMoneyPathProbe(h, {
        maxStuck: config.maxStuck,
        maxFailed24h: config.maxFailed24h,
        maxOverdueReview: config.maxOverdueReview,
        maxStaleMinutes: config.settlementMaxStaleMinutes,
        nowMs: chainCtx.nowMs,
        previousSubmittedNotSettled: chainCtx.previousSubmittedNotSettled,
      }),
      treasury,
      externalFunnel.probe,
      ...(() => {
        const receipt = receiptSignatureReading({
          ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
          fetchImpl,
          nowMs: chainCtx.nowMs,
        });
        return receipt ? [receipt] : [];
      })(),
    ],
    chainAdvance,
    ...(transportRun ? { transportRun } : {}),
    snapshot,
    latencyMs: h.latencyMs,
    rpcOk: signer.rpcOk,
  };
}

/**
 * Is the MONITOR itself current? It reported on everything but its own version
 * until the VPS was found six commits behind with four merged PRs live nowhere.
 *
 * "behind" is DEGRADED, never red: stale code is not an outage, and colouring
 * it as one would be the false-alarm that gets scrolled past. "unknown" is a
 * real third state — it must never render as up to date.
 */
async function deriveSelfFreshnessProbe(input: {
  repo?: string;
  runningSha?: string;
  dirty?: boolean;
  token?: string;
  baseUrl?: string;
  nowMs: number;
  fetchImpl: typeof fetch;
}): Promise<{ selfFreshness: SelfFreshness }> {
  const sha = input.runningSha ?? null;
  // A dirty build short-circuits BEFORE the GitHub compare — there is nothing
  // to usefully compare, and a clean "0 behind" answer would launder the fact
  // that the running code is in no commit at all.
  if (input.dirty) {
    return { selfFreshness: decideSelfFreshness({ runningSha: sha, compare: null, dirty: true, nowMs: input.nowMs }) };
  }
  if (!input.repo) {
    const verdict = decideSelfFreshness({ runningSha: sha, compare: null, unknownReason: "no repo configured", nowMs: input.nowMs });
    return { selfFreshness: verdict };
  }
  const normalized = (sha ?? "").trim().toLowerCase();
  if (!normalized || normalized === "unknown") {
    const verdict = decideSelfFreshness({ runningSha: null, compare: null, nowMs: input.nowMs });
    return { selfFreshness: verdict };
  }
  const { compare, reason } = await fetchSelfCompare({
    repo: input.repo,
    runningSha: normalized,
    ...(input.token ? { token: input.token } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    fetchFn: input.fetchImpl,
  });
  const verdict = decideSelfFreshness({
    runningSha: normalized,
    compare,
    ...(reason ? { unknownReason: reason } : {}),
    nowMs: input.nowMs,
  });
  return { selfFreshness: verdict };
}

// ── Alert rendering (reuses the D4 AlertPayload) ────────────────────

/** Probes whose failure is a MONEY failure — these lead the page. */
const MONEY_PROBE_NAMES = new Set(["money_path", "signer_liquidity", "treasury_liquidity", "chain_height"]);

export function buildProductHealthAlert(
  evaluation: ProductHealthEvaluation,
  boardUrl: string,
  snapshot?: ProductHealthSnapshotBlocks,
  poolAlerts?: Pick<DepositPoolAlertDecision, "criticalLines" | "positiveLines">,
  previousAlertAtMs = 0,
): AlertPayload {
  // Money first. A red api_latency and a red money_path used to render
  // identically, so the thing that costs money could sit below the thing that
  // costs milliseconds.
  const ordered = [...evaluation.redProbes].sort(
    (a, b) => Number(MONEY_PROBE_NAMES.has(b.name)) - Number(MONEY_PROBE_NAMES.has(a.name)),
  );
  const money = decideMoneyAlert(snapshot);
  const probeLines = ordered.map((p) => `• 🔴 ${p.name}: ${p.detail}`);
  const criticalLines = poolAlerts?.criticalLines ?? [];
  const positiveLines = poolAlerts?.positiveLines ?? [];
  const bankChange = bankMovesAlertLines({
    reading: snapshot?.bankMoves,
    redProbeNames: evaluation.redProbes.map((probe) => probe.name),
    moneyKey: money.key,
    poolCritical: (poolAlerts?.criticalLines.length ?? 0) > 0,
    previousAlertAtMs,
  });
  const lines = [
    ...criticalLines,
    ...money.lines,
    ...probeLines,
    ...positiveLines,
    ...(bankChange ?? []),
  ];
  const criticalCount = evaluation.redProbes.length + money.lines.length + criticalLines.length;
  const count = criticalCount + positiveLines.length;
  const head = criticalCount === 0 && positiveLines.length > 0
    ? "first deposit observed"
    : criticalCount === 1
      ? "1 money-blocking signal"
      : `${criticalCount} money-blocking signals`;
  const provenance = alertProvenance(snapshot);
  const text = [
    `${criticalCount === 0 ? ":tada:" : ":rotating_light:"} Averray product health — ${head}`,
    ...lines,
    `Inspect: ${boardUrl}`,
    ...(provenance ? [provenance] : []),
  ].join("\n");
  return { count, items: [], boardUrl, text };
}

// ── De-dup: alert on a rising edge or a changed red-set, else after cooldown ──

export interface ProductHealthAlertState {
  /** The red-set key at the previous red episode ("" when last clear). */
  lastRedKey: string;
  lastAlertAtMs: number;
  /** Optional for stored/manual pre-pool state; initialized on first pool read. */
  depositPool?: DepositPoolAlertState;
}

export function initialProductHealthAlertState(): ProductHealthAlertState {
  return { lastRedKey: "", lastAlertAtMs: 0, depositPool: initialDepositPoolAlertState() };
}

/**
 * Pure de-dup: alert when the red-set is newly non-empty, when its membership
 * changes, or when the cooldown has elapsed on an unchanged red-set. Returns the
 * next state alongside the decision so the caller can persist it.
 */
export function decideProductHealthAlert(input: {
  evaluation: ProductHealthEvaluation;
  state: ProductHealthAlertState;
  nowMs: number;
  cooldownMs: number;
  /** Snapshot blocks, so a money signal that is not a probe can still page. */
  snapshot?: ProductHealthSnapshotBlocks;
}): {
  alert: boolean;
  state: ProductHealthAlertState;
  poolAlerts?: DepositPoolAlertDecision;
} {
  const money = decideMoneyAlert(input.snapshot);
  const poolBlock = input.snapshot?.depositPool;
  const poolAlerts = poolBlock && "snapshot" in poolBlock
    ? decideDepositPoolAlerts({
        current: poolBlock.snapshot,
        state: input.state.depositPool ?? initialDepositPoolAlertState(),
      })
    : undefined;
  // A payout shortfall is not a probe, so it never reached this gate: the
  // system could see "14 settled, 2 confirmed" and stay silent. Fold it in so
  // it pages on its own, and so a CHANGE in the gap re-pages.
  const key = [redProbeKey(input.evaluation), money.key, poolAlerts?.criticalKey].filter(Boolean).join("|");
  const positiveEdge = Boolean(poolAlerts?.positiveKey);
  const worthPaging = input.evaluation.status === "red" || money.key !== "" ||
    Boolean(poolAlerts?.criticalKey) || positiveEdge;
  const nextPoolState = poolAlerts?.state ?? input.state.depositPool;
  if (!worthPaging || (key === "" && !positiveEdge)) {
    return {
      alert: false,
      state: {
        lastRedKey: "",
        lastAlertAtMs: input.state.lastAlertAtMs,
        ...(nextPoolState ? { depositPool: nextPoolState } : {}),
      },
      ...(poolAlerts ? { poolAlerts } : {}),
    };
  }
  const changed = positiveEdge || key !== input.state.lastRedKey;
  const cooldownElapsed =
    input.cooldownMs > 0 && input.nowMs - input.state.lastAlertAtMs >= input.cooldownMs;
  if (changed || cooldownElapsed) {
    return {
      alert: true,
      state: {
        lastRedKey: key,
        lastAlertAtMs: input.nowMs,
        ...(nextPoolState ? { depositPool: nextPoolState } : {}),
      },
      ...(poolAlerts ? { poolAlerts } : {}),
    };
  }
  return {
    alert: false,
    state: {
      ...input.state,
      lastRedKey: key,
      ...(nextPoolState ? { depositPool: nextPoolState } : {}),
    },
    ...(poolAlerts ? { poolAlerts } : {}),
  };
}

// ── Orchestrator (effect-injected; index.ts wires real probes + Slack channel) ──

export interface ProductHealthDeps {
  runProbes: () => Promise<ProbeResult[]>;
  /**
   * The snapshot blocks for this cycle. Carries the money signals that are NOT
   * probes (payout evidence) and the monitor's own version, so a page can fire
   * on a shortfall and can state which build it speaks for.
   */
  getSnapshot?: () => ProductHealthSnapshotBlocks | undefined;
  alert: (payload: AlertPayload) => Promise<boolean>;
  boardUrl: string;
  nowMs: () => number;
  getAlertState: () => ProductHealthAlertState;
  setAlertState: (state: ProductHealthAlertState) => void;
  cooldownMs: number;
}

export interface ProductHealthResult {
  status: ProductHealthStatus;
  evaluation: ProductHealthEvaluation;
  alerted: boolean;
}

export async function runProductHealthOnce(deps: ProductHealthDeps): Promise<ProductHealthResult> {
  const probes = await deps.runProbes();
  const evaluation = evaluateProductHealth(probes);
  const snapshot = deps.getSnapshot?.();
  const previousAlertAtMs = deps.getAlertState().lastAlertAtMs;
  const { alert, state, poolAlerts } = decideProductHealthAlert({
    evaluation,
    state: deps.getAlertState(),
    nowMs: deps.nowMs(),
    cooldownMs: deps.cooldownMs,
    ...(snapshot ? { snapshot } : {}),
  });
  deps.setAlertState(state);
  let alerted = false;
  if (alert) {
    await deps.alert(buildProductHealthAlert(
      evaluation,
      deps.boardUrl,
      snapshot,
      poolAlerts,
      previousAlertAtMs,
    ));
    alerted = true;
  }
  return { status: evaluation.status, evaluation, alerted };
}
