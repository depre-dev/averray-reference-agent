// The operator verdict — ONE implementation, shared by the board and the API.
//
// The board renders this. `GET /monitor/product-health` emits it. An agent
// reading that endpoint therefore reads the board's CONCLUSION, not the raw
// facts it would otherwise have to judge for itself.
//
// That matters more than it sounds. Without this, an agent watching the product
// forms its own opinion from the same probes, and the two verdicts disagree —
// one deterministic and tested, one able to hallucinate. The first time the
// agent calls the deliberately-empty treasury reserve a problem, or reports
// long-acknowledged capability warnings as a new fault, the operator stops
// believing it. Then the agent is worse than nothing, because it also costs
// attention.
//
// So: the verdict is decided here, once. The board displays it. The agent
// explains it. Neither re-derives it.
//
// Inputs are STRUCTURAL on purpose — the service and the UI each keep their own
// ProductHealth interface, and this module deliberately depends on neither.

export type VerdictStatus = "ok" | "degraded" | "red";
export type VerdictTone = "ok" | "degraded" | "red" | "awaiting";

/**
 * Whether the probe OBSERVED its subject — a second axis, orthogonal to status.
 *
 * `"unknown"` means it took no reading at all (the transport failed before any
 * response arrived). That is never evidence the subject is degraded, so an
 * unknown reading is greyed and cannot take the verdict — up until the probe
 * itself decides the fault has persisted long enough to red, which is a claim
 * about REACHABILITY and is worded as one.
 *
 * Explicit observed readings override awaiting-data prose. Absent retains legacy inference.
 */
export type VerdictReading = "observed" | "unknown";

export interface VerdictProbe {
  name: string;
  status: VerdictStatus;
  detail: string;
  reading?: VerdictReading;
}

export interface VerdictPool {
  label: string;
  /** null = not readable. Never coerce to 0 — that would be a claim. */
  amount: number | null;
  floor?: number | null;
  status: VerdictStatus;
}

export interface VerdictPayout {
  status: "confirmed" | "shortfall" | "unverified";
  confirmedCount: number | null;
  /** Payment-expected terminals only; zero-pay terminals never enter the gap. */
  settledCount: number | null;
  zeroPayCount?: number | null;
}

/**
 * A floored pool's projected time to its floor.
 *
 * `estimable` and a non-null `hoursToFloor` are the producer's own honesty
 * gates — too few samples, too short a window, flat, or refilling all resolve
 * to not-estimable — so a single reading cannot manufacture urgency.
 */
export interface VerdictRunway {
  label: string;
  hoursToFloor: number | null;
  burnPerHour: number | null;
  unit: string;
  estimable: boolean;
  status: VerdictStatus;
}

export interface VerdictInput {
  /** false = the heartbeat routine is off. Not a healthy state — an unknown one. */
  enabled: boolean;
  checks: number;
  probes: VerdictProbe[];
  pools?: VerdictPool[];
  payout?: VerdictPayout;
  /** Time-to-floor projections. Absent → no projection is made. */
  runway?: VerdictRunway[];
}

/**
 * Why the verdict is what it is, as an enum.
 *
 * An agent must never string-match "BELOW FLOOR" out of the headline. The
 * headline is prose for a human and may be reworded; `reason` is the contract.
 */
export type VerdictReason =
  | "not-watching"
  | "no-data"
  | "floor-breach"
  | "probe-red"
  | "payout-shortfall"
  | "probe-degraded"
  | "probe-unknown"
  | "pool-draining"
  | "nominal"
  | "monitor-not-refreshing";

export interface OpsVerdict {
  /** The one line, sized on the board to be read across a room. */
  headline: string;
  tone: VerdictTone;
  /** Counts and the leading detail — never vibes. */
  sub: string;
  /** "7 ok / 1 degraded (acknowledged) / 0 red". */
  census: string;
  reason: VerdictReason;
}

// Forward-compat phrasings from the product: "awaiting …", "not exposed [by
// /health] yet", "does not expose … yet", "not wired yet". `not expose` (no
// trailing d) matches both "not exposed" and "does not expose".
const AWAITING_RE = /awaiting|not expose|not wired|not configured|unconfigured|no data/i;

/**
 * A probe whose degraded status is really "upstream data not wired yet".
 *
 * ONLY `degraded`. This read `status !== "red"` until it was found to also sweep
 * in `ok` — and matching here is not cosmetic. An awaiting probe is dropped from
 * `unacknowledgedDegraded` (so it cannot raise the verdict) and is subtracted
 * from the ok count, rendering grey.
 *
 * So an `ok` probe whose prose merely contained one of these words was silently
 * demoted. `external_funnel` hit exactly that: it reported `ok` with the detail
 * "1 awaiting review" — a real job under review, nothing missing — and the board
 * greyed it and stopped counting it green. Renaming that one string fixed the
 * symptom and left the mechanism armed for the next probe to word itself badly.
 *
 * The rule that makes it unrepresentable: a probe reporting `ok` HAS its data.
 * That is what ok means, so prose cannot demote it. Only a `degraded` probe can
 * be degraded *because* something upstream is missing. `red` was already
 * excluded for the mirror-image reason — page-worthy leads whatever its detail
 * says.
 *
 * Note this now matches the shape of `isAcknowledgedProbe` below, which has
 * required `degraded` all along. They are siblings and should never have
 * differed.
 */
export function isAwaitingProbe(probe: { status: VerdictStatus; detail: string; reading?: VerdictReading }): boolean {
  // A probe that took no reading is grey by DECLARATION, not by prose. That is
  // the whole point of the second axis: the paragraph above is a list of ways
  // the string-matching version got it wrong, and every one of them is a bug
  // this branch cannot have.
  //
  // `red` is excluded for the same reason it always was — a page-worthy probe
  // leads the verdict whatever else is true of it. A red WITH an unknown reading
  // is not silently downgraded; it is worded as unreachability instead of as a
  // verdict on the subject (see deriveOpsVerdict).
  if (probe.reading === "observed") return false;
  if (probe.reading === "unknown") return probe.status !== "red";
  return probe.status === "degraded" && AWAITING_RE.test(probe.detail);
}

/**
 * A probe with no reading of its subject — grey, and never a finding about it.
 *
 * `status` is typed loosely on purpose. Several consumers (the morning digest
 * among them) carry probes with a bare `string` status, and the alternative to
 * accepting them is a second copy of this predicate living somewhere else. This
 * file already documents where that road goes: the awaiting classifier was
 * duplicated once under a comment reading "mirrors the frontend's regex", and
 * the two drifted. One classifier, slightly loose, beats two that agree today.
 */
export function isUnknownReadingProbe(probe: { status: string; reading?: string }): boolean {
  return probe.reading === "unknown" && probe.status !== "red";
}

// A degradation the operator has already triaged and declared expected. On
// mainnet `capabilities` reads "4/7 up · 2 warnings acknowledged", and has done
// for weeks.
const ACKNOWLEDGED_RE = /\backnowledged\b/i;

/**
 * Has this degradation already been looked at and accepted?
 *
 * A permanently-lit alarm is one the operator learns to scroll past, and that
 * makes the NEXT alarm invisible — a false red costs as much as a false green.
 * An acknowledged probe therefore does not take the headline.
 *
 * It is never hidden: it keeps its amber dot on the board and is counted by
 * name in the census. Only the shouting stops. A `red` probe is never
 * acknowledgeable — page-worthy always leads, whatever its detail says.
 */
export function isAcknowledgedProbe(probe: { status: VerdictStatus; detail: string }): boolean {
  return probe.status === "degraded" && ACKNOWLEDGED_RE.test(probe.detail);
}

/** Degraded, and nobody has signed it off — the ones that earn the headline. */
function unacknowledgedDegraded(probes: readonly VerdictProbe[]): VerdictProbe[] {
  return probes.filter(
    (p) => p.status === "degraded" && !isAwaitingProbe(p) && !isAcknowledgedProbe(p),
  );
}

/** Acknowledged degradations are COUNTED and LABELLED, never dropped.
 *
 *  "Unknown" gets its own bucket rather than being folded into "awaiting data".
 *  They are different facts — awaiting means the product does not publish this
 *  yet, unknown means we could not read what it does publish — and a reader
 *  deciding whether to trust the rest of the board needs to tell them apart. */
export function probeCensus(probes: readonly VerdictProbe[]): string {
  const unknown = probes.filter(isUnknownReadingProbe).length;
  const awaiting = probes.filter((p) => isAwaitingProbe(p) && !isUnknownReadingProbe(p)).length;
  const red = probes.filter((p) => p.status === "red").length;
  const acked = probes.filter((p) => isAcknowledgedProbe(p) && !isAwaitingProbe(p)).length;
  const degraded = unacknowledgedDegraded(probes).length;
  const ok = probes.length - red - degraded - acked - awaiting - unknown;
  const parts = [`${ok} ok`];
  if (degraded > 0) parts.push(`${degraded} degraded`);
  if (acked > 0) parts.push(`${acked} degraded (acknowledged)`);
  if (awaiting > 0) parts.push(`${awaiting} awaiting data`);
  if (unknown > 0) parts.push(`${unknown} unknown`);
  parts.push(`${red} red`);
  return parts.join(" / ");
}

/** "−2", or "gap unknown" when either side of the comparison is missing. */
export function payoutGap(payout: VerdictPayout | undefined): string {
  if (!payout || payout.confirmedCount == null || payout.settledCount == null) return "gap unknown";
  return `−${Math.max(0, payout.settledCount - payout.confirmedCount)}`;
}

/** Human label for a probe name, e.g. `money_path` → "Money path". */
const PROBE_LABELS: Record<string, string> = {
  product_api: "Product API",
  api_latency: "API latency",
  disk_headroom: "Disk headroom",
  chain_height: "Chain height",
  capabilities: "Capabilities",
  signer_liquidity: "Signer liquidity",
  treasury_liquidity: "Treasury",
  money_path: "Money path",
};

export function verdictProbeLabel(name: string): string {
  return PROBE_LABELS[name] ?? name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * Decide the verdict.
 *
 * The ordering IS the hierarchy, and it is deliberate:
 *
 *   breached floor  — the money stops moving when a pool empties
 *   red probe       — page-worthy
 *   payout shortfall— the chain says money did not move
 *   degradation     — watch it
 *   draining pool   — nothing has breached, but one is heading for its floor
 *   nominal
 *
 * `unverified` payout evidence is NOT in that list. It means we cannot see the
 * chain, which is an instrument fault, not a money fault; raising the verdict
 * on it is the false red that trains an operator to ignore verdicts.
 *
 * Note what this function does NOT take: any notion of a client connection, or
 * a clock. Data age and transport state are properties of the READER, not of
 * the product — the board layers its own "last known state" relabeling on top,
 * and an agent polling the endpoint applies its own staleness judgement.
 */
export function deriveOpsVerdict(input: VerdictInput): OpsVerdict {
  const { enabled, checks, probes, pools = [], payout, runway = [] } = input;

  if (!enabled) {
    return {
      headline: "NOT WATCHING",
      tone: "awaiting",
      sub: "PRODUCT_HEALTH_ENABLED is unset — nothing is probing the live product.",
      census: probeCensus(probes),
      reason: "not-watching",
    };
  }
  if (checks === 0) {
    return {
      headline: "NO DATA YET",
      tone: "awaiting",
      sub: "The heartbeat runs every couple of minutes. Nothing is known until it does.",
      census: probeCensus(probes),
      reason: "no-data",
    };
  }

  const census = probeCensus(probes);
  const shortfall = payout?.status === "shortfall";

  // A pool is only "breached" when we can actually READ it against a real
  // floor. An unreadable balance is unknown, and unknown is not a breach.
  const breached = pools.filter(
    (p) => p.status === "red" && p.amount != null && p.floor != null && p.floor > 0,
  );
  if (breached.length > 0) {
    const lead = breached[0]!;
    const extra = breached.length > 1 ? ` +${breached.length - 1}` : "";
    return {
      headline: `${lead.label.toUpperCase()} BELOW FLOOR${extra}`,
      tone: "red",
      sub: [
        shortfall ? `on-chain payout shortfall (${payoutGap(payout)})` : null,
        census,
        "payouts halt when the reward bank empties",
      ]
        .filter(Boolean)
        .join(" · "),
      census,
      reason: "floor-breach",
    };
  }

  const reds = probes.filter((p) => p.status === "red");
  if (reds.length > 0) {
    const lead = reds[0]!;
    const extra = reds.length > 1 ? ` +${reds.length - 1}` : "";
    // A red we could not READ is a red about the path, not about the subject.
    // "PRODUCT API RED" over a container DNS failure is the false alarm that
    // cost an operator five hours of believing the product was down on
    // 2026-08-06; "PRODUCT API UNREACHABLE" is the same alarm, truthfully named.
    const unreadable = lead.reading === "unknown";
    return {
      headline: `${verdictProbeLabel(lead.name).toUpperCase()} ${unreadable ? "UNREACHABLE" : "RED"}${extra}`,
      tone: "red",
      sub: `${lead.detail} · ${census}`,
      census,
      reason: "probe-red",
    };
  }

  if (shortfall) {
    return {
      headline: "PAYOUT SHORTFALL",
      tone: "red",
      // The funnel can read perfectly clean while this is true. Say so — the
      // reader is about to look at counts that disagree with this verdict.
      sub: `${payoutGap(payout)} settled jobs have no on-chain proof · the funnel reads clean · ${census}`,
      census,
      reason: "payout-shortfall",
    };
  }

  const degraded = unacknowledgedDegraded(probes);
  if (degraded.length > 0) {
    const lead = degraded[0]!;
    const extra = degraded.length > 1 ? ` +${degraded.length - 1}` : "";
    return {
      headline: `${verdictProbeLabel(lead.name).toUpperCase()} DEGRADED${extra}`,
      tone: "degraded",
      sub: `${lead.detail} · ${census}`,
      census,
      reason: "probe-degraded",
    };
  }

  // NOTHING READ IS NOT NOTHING WRONG.
  //
  // Ranked below observed degradations on purpose: a fault you can see is more
  // actionable than one you cannot, and burying it under "we could not read
  // four probes" would be its own kind of blindness.
  //
  // But it MUST outrank nominal. During the 2026-08-06 DNS failure the four
  // /health-derived probes had no reading at all, and with them correctly
  // greyed out the remaining probes were green — so without this branch the
  // board would answer a blind monitor with "NOMINAL". That is the fake green
  // this whole file exists to prevent, arrived at from the opposite direction.
  //
  // Tone is `awaiting`, not `degraded`: grey says "we do not know", amber would
  // say "something is wrong with the product", and the entire point is that we
  // have not established that.
  const unknown = probes.filter(isUnknownReadingProbe);
  if (unknown.length > 0) {
    const lead = unknown[0]!;
    const extra = unknown.length > 1 ? ` +${unknown.length - 1}` : "";
    return {
      headline: `${verdictProbeLabel(lead.name).toUpperCase()} UNKNOWN${extra}`,
      tone: "awaiting",
      sub: `${lead.detail} · ${census}`,
      census,
      reason: "probe-unknown",
    };
  }

  // Nothing has BREACHED — but a pool can be visibly draining toward its floor
  // while every probe still reads green. That was live on mainnet: seven probes
  // green while the co-pilot was simultaneously saying "signer gas ~13h to
  // floor, top up before settlement halts". A board that says NOMINAL through
  // that is technically correct and operationally useless.
  //
  // A projection is NOT a breach, so this never takes the red tone and never
  // outranks a real degradation — it only stops the board claiming all-clear
  // while something is heading for a cliff.
  const draining = runway
    .filter((r) => r.estimable && r.hoursToFloor !== null && (r.status === "red" || r.status === "degraded"))
    .sort((a, b) => (a.hoursToFloor ?? 0) - (b.hoursToFloor ?? 0));
  if (draining.length > 0) {
    const lead = draining[0]!;
    const extra = draining.length > 1 ? ` +${draining.length - 1}` : "";
    const hours = lead.hoursToFloor ?? 0;
    const when = hours <= 0 ? "at its floor" : hours < 1 ? "<1h to floor" : `~${Math.round(hours)}h to floor`;
    const burn =
      lead.burnPerHour && lead.burnPerHour > 0
        ? `${lead.burnPerHour >= 1 ? lead.burnPerHour.toFixed(1) : lead.burnPerHour.toFixed(2)} ${lead.unit}/h`
        : null;
    return {
      headline: `${lead.label.toUpperCase()} ${when.toUpperCase()}${extra}`,
      tone: "degraded",
      sub: [
        burn ? `projected from a ${burn} trend` : "projected from the recent trend",
        "nothing has breached yet",
        census,
      ].join(" · "),
      census,
      reason: "pool-draining",
    };
  }

  return {
    headline: "NOMINAL",
    tone: "ok",
    sub: [
      payout?.status === "confirmed" ? "money is moving and proven on-chain" : null,
      pools.some((p) => p.floor != null && p.floor > 0) ? "all floors clear" : null,
      census,
    ]
      .filter(Boolean)
      .join(" · "),
    census,
    reason: "nominal",
  };
}

/**
 * How many check intervals may pass with no completed product-health tick
 * before the monitor itself is the incident.
 *
 * This is the monitor's clock, not the product's. A snapshot older than this
 * is not "data stale" — the heartbeat stopped finishing, and the board must
 * say so in red. Two intervals: one missed check is late, two is a freeze.
 */
export const MONITOR_REFRESH_MULTIPLE = 2;

export interface MonitorRefreshClock {
  enabled: boolean;
  /** Epoch ms of the last tick that finished. Null when none has. */
  lastCompletedAtMs: number | null | undefined;
  /**
   * Epoch ms when this process armed the heartbeat. Used only when no tick
   * has ever completed, so a first tick that hangs still becomes visible.
   */
  heartbeatStartedAtMs?: number | null;
  nowMs: number;
  checkIntervalMs: number | null | undefined;
}

/** The freeze anchor, or null when the heartbeat is still inside its budget. */
export function monitorRefreshOverdue(input: MonitorRefreshClock): { sinceMs: number } | null {
  if (!input.enabled) return null;
  const interval = input.checkIntervalMs;
  if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) return null;
  const anchor = input.lastCompletedAtMs ?? input.heartbeatStartedAtMs ?? null;
  if (anchor == null || !Number.isFinite(anchor)) return null;
  if (input.nowMs - anchor < interval * MONITOR_REFRESH_MULTIPLE) return null;
  return { sinceMs: anchor };
}

/**
 * Replace the product verdict when the monitor itself has stopped refreshing.
 *
 * The product verdict is about the last snapshot. Serving it under a soft
 * "stale" label is how a five-hour freeze on 2026-10-10 looked like a poll
 * hiccup. The headline names the monitor and the time of the last finish.
 */
export function withMonitorRefresh(core: OpsVerdict, input: MonitorRefreshClock): OpsVerdict {
  const overdue = monitorRefreshOverdue(input);
  if (!overdue) return core;
  return {
    headline: `monitor not refreshing since ${new Date(overdue.sinceMs).toISOString()}`,
    tone: "red",
    sub: "no product-health check has finished — the numbers below are not being refreshed",
    census: core.census,
    reason: "monitor-not-refreshing",
  };
}
