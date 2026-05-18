import React from "react";
import { Icon, Spinner, cellStatus } from "./icons.jsx";
import { Tooltip, buildSurplusRec } from "./explainer.jsx";
import { ConfirmModal, useHoldToConfirm } from "./confirm-modal.jsx";
import { DataInaccuraciesModal } from "./data-inaccuracies-modal.jsx";
import { NetworkChat } from "./network-chat.jsx";
import { NETWORK_DATA } from "../data/network-data.js";
import { isAllFleets } from "../data/fleets.js";
import { FleetScopeBanner } from "./fleet-scope-banner.jsx";
const { useState, useEffect, useRef, useMemo } = React;

// Format a timestamp delta as relative age ("12s ago", "3m ago")
function ago(ts, now) {
  const s = Math.max(1, Math.floor((now - ts) / 1000));
  if (s < 60) return s + "s ago";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  return h + "h ago";
}

// Simple sparkline path builder
function sparkPath(values, w, h) {
  if (!values.length) return "";
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const range = Math.max(0.0001, max - min);
  const step = w / (values.length - 1 || 1);
  return values.map((v, i) => {
    const x = i * step;
    const y = h - ((v - min) / range) * h;
    return (i === 0 ? "M" : "L") + x.toFixed(1) + "," + y.toFixed(1);
  }).join(" ");
}

// ConfirmModal + SEVERITY_META / REVERSIBLE_META / ImpactRow live in
// ./confirm-modal.jsx — shared between Command Center broad actions and
// Balance Manager day/all launches.

function CommandCenter({ data: rawData, launched, launchAll, launchDay, launchAgent, applyLaunches, actionableCell, isLaunched, cellKey, actionHistory, setHistoryOpen, updateTweak, logAction, showToast, selectedFleet, selectedCell, expandedRegion, lastAction, acceptLoad }) {
  // Ticking clock for "live" feel
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Phase 2 fleet scope. For local fleets, narrow the network to the fleet's
  // single region so every metric, the hotspot list, and the week glance all
  // re-frame around that region instead of the full network.
  const data = useMemo(() => {
    if (isAllFleets(selectedFleet) || selectedFleet?.scope !== "local") return rawData;
    return {
      ...rawData,
      regions: rawData.regions.filter(r => r.id === selectedFleet.regionId),
    };
  }, [rawData, selectedFleet]);

  // Data-quality modal state. Triggered by the warning chip in the status bar.
  const [dqModalOpen, setDqModalOpen] = useState(false);
  const dataInaccuracies = data.dataInaccuracies || [];
  const dqCounts = useMemo(() => ({
    dropped: dataInaccuracies.filter(r => r.outcome === "dropped").length,
    warnings: dataInaccuracies.filter(r => r.outcome === "warning").length,
  }), [dataInaccuracies]);

  // ——— Derived metrics ———
  const metrics = useMemo(() => {
    let totalCells = 0;
    let onPlan = 0;
    let deficitCells = 0;
    let surplusCells = 0;
    let loadsAtRisk = 0;       // un-procured shortfall across all cells
    let customerLoadsAtRisk = 0;
    let surplusCapacity = 0;
    let actionableOpen = 0;     // actionable & not launched
    let actionableLaunched = 0;
    let totalCustomerLoads = 0;
    data.regions.forEach(r => {
      data.days.forEach((_, di) => {
        totalCells++;
        const c = data.cells[r.id][di];
        totalCustomerLoads += c.customerLoadsIncoming || 0;
        if (c.target === c.balance) { onPlan++; return; }
        if (c.target > c.balance) {
          deficitCells++;
          const short = c.target - c.balance;
          const committed = Math.min(c.customerLoadsIncoming || 0, short);
          const toProcure = Math.max(0, short - committed);
          loadsAtRisk += toProcure;
          customerLoadsAtRisk += committed;
        } else {
          surplusCells++;
          surplusCapacity += c.balance - c.target;
        }
        if (actionableCell(r.id, di)) {
          if (isLaunched(r.id, di)) actionableLaunched++;
          else actionableOpen++;
        }
      });
    });
    const onPlanPct = totalCells > 0 ? Math.round((onPlan / totalCells) * 100) : 100;
    return {
      totalCells, onPlan, deficitCells, surplusCells,
      loadsAtRisk, customerLoadsAtRisk, surplusCapacity,
      actionableOpen, actionableLaunched, totalCustomerLoads,
      onPlanPct,
    };
  }, [data, launched]);

  // Hotspots — worst regions by total short loads over the week (un-launched)
  const hotspots = useMemo(() => {
    return data.regions.map(r => {
      let totalShort = 0;
      let totalSurplus = 0;
      let deficitDays = 0;
      let launchedDays = 0;
      const spark = [];
      data.days.forEach((_, di) => {
        const c = data.cells[r.id][di];
        const diff = c.target - c.balance;
        if (diff > 0) {
          totalShort += diff;
          deficitDays++;
          spark.push({ v: diff, kind: "deficit" });
        } else if (diff < 0) {
          totalSurplus += -diff;
          spark.push({ v: -diff, kind: "surplus" });
        } else {
          spark.push({ v: 0, kind: "balanced" });
        }
        if (isLaunched(r.id, di)) launchedDays++;
      });
      const score = totalShort * 10 + totalSurplus;
      return { region: r, totalShort, totalSurplus, deficitDays, launchedDays, spark, score };
    }).sort((a, b) => b.score - a.score).slice(0, 6);
  }, [data, launched]);

  // Per-cell hotspots (region × day) — matches Balance Manager cell semantics:
  // "to procure" = shortfall AFTER customer commitments absorb their share.
  // Deficit cells rank above surplus cells; tie-break by magnitude.
  const hotspotCells = useMemo(() => {
    const cells = [];
    data.regions.forEach(r => {
      data.days.forEach((d, di) => {
        const c = data.cells[r.id][di];
        const shortCount = Math.max(0, c.target - c.balance);
        const committedShort = Math.min(c.customerLoadsIncoming || 0, shortCount);
        const toProcure = Math.max(0, shortCount - committedShort);
        const surplus = Math.max(0, c.balance - c.target);
        const launchedHere = isLaunched(r.id, di);
        if (toProcure > 0) {
          cells.push({
            region: r, day: d, dayIdx: di, cell: c,
            kind: "deficit",
            toProcure, shortCount, committedShort,
            magnitude: toProcure,
            score: toProcure * 10,
            launched: launchedHere,
          });
        } else if (surplus > 0) {
          cells.push({
            region: r, day: d, dayIdx: di, cell: c,
            kind: "surplus",
            surplus,
            magnitude: surplus,
            score: surplus,
            launched: launchedHere,
          });
        }
      });
    });
    return cells.sort((a, b) => b.score - a.score).slice(0, 6);
  }, [data, launched]);

  // Day strip — per-day cell distribution.
  // Color mirrors the Balance Manager cells: a region is "deficit" only when
  // it still needs to procure AFTER customer commitments absorb their share.
  // Cells where the shortfall is fully covered by inbound customer loads paint
  // as "balanced" (same "On plan" semantic the main matrix uses).
  const dayStrip = useMemo(() => {
    return data.days.map((d, di) => {
      const cells = data.regions.map(r => {
        const c = data.cells[r.id][di];
        const shortCount = Math.max(0, c.target - c.balance);
        const committedShort = Math.min(c.customerLoadsIncoming || 0, shortCount);
        const toProcure = Math.max(0, shortCount - committedShort);
        const surplus = Math.max(0, c.balance - c.target);
        let kind, magnitude;
        if (surplus > 0) {
          kind = "surplus";
          magnitude = surplus;
        } else if (toProcure > 0) {
          kind = "deficit";
          magnitude = toProcure;
        } else {
          kind = "balanced";
          magnitude = 0;
        }
        const small = magnitude > 0 && magnitude <= 3;
        const launched = isLaunched(r.id, di);
        return { kind, small, launched, magnitude };
      });
      const gaps = cells.filter(c => c.kind === "deficit").length;
      const launchedCt = cells.filter(c => c.launched).length;
      return { d, di, cells, gaps, launchedCt };
    });
  }, [data, launched]);

  // ——— Synthetic live feed ———
  // Seed with initial entries + append something subtly every 6-10s
  const [feed, setFeed] = useState(() => [
    { id: "seed-1", source: "system", title: "Optimizer solved network plan", detail: "12 regions · 7 days · " + data.meta.totalLoads + " loads", ts: Date.now() - 47 * 1000, dot: "done", icon: "check" },
    { id: "seed-2", source: "agent",  title: "Inbound EDI burst detected", detail: "23 tenders · Kroger, Target, Walmart", ts: Date.now() - 2 * 60 * 1000, dot: "info", icon: "edi" },
    { id: "seed-3", source: "loads",  title: "Brokerage settlement completed", detail: "$14,280 · 8 loads · lane AL→GA", ts: Date.now() - 4 * 60 * 1000, dot: "done", icon: "dollar" },
    { id: "seed-4", source: "system", title: "Weather advisory ingested", detail: "I-70 corridor — reduced speeds Thu–Fri", ts: Date.now() - 6 * 60 * 1000, dot: "warn", icon: "warn" },
  ]);

  // Merge action-history items into feed (reverse-chronological)
  const mergedFeed = useMemo(() => {
    const hist = (actionHistory || []).map(h => ({
      id: "hist-" + h.id,
      source: (h.source || "Procurement Agent").toLowerCase().includes("customer") ? "customer"
           : (h.source || "").toLowerCase().includes("load") ? "loads"
           : "agent",
      title: h.title,
      detail: h.detail,
      ts: h.ts,
      dot: "running",
      icon: h.icon || "target",
    }));
    return [...hist, ...feed].sort((a, b) => b.ts - a.ts).slice(0, 12);
  }, [feed, actionHistory]);

  // Randomly inject subtle background events
  useEffect(() => {
    const tick = () => {
      const pool = [
        { source: "agent", title: "Capacity check · WEST cluster", detail: "No action needed — within tolerance", dot: "info", icon: "check" },
        { source: "loads", title: "Load MX-9244 self-dispatched", detail: "DAL → HOU · driver #2817 · on-time", dot: "done", icon: "truck" },
        { source: "customer", title: "Target tender accepted", detail: "4 loads · $6,120 · CHI → IN", dot: "done", icon: "edi" },
        { source: "agent", title: "Spot-market scan completed", detail: "14 lanes · best ask $1.82/mi", dot: "info", icon: "search" },
        { source: "system", title: "Driver hours-of-service sync", detail: "67 drivers · 3 approaching limit", dot: "warn", icon: "clock" },
        { source: "agent", title: "Broker bid responded", detail: "Accepted · DSV · lane GA-N → FL", dot: "done", icon: "check" },
      ];
      const pick = pool[Math.floor(Math.random() * pool.length)];
      setFeed(prev => [
        { ...pick, id: "auto-" + Date.now(), ts: Date.now() },
        ...prev,
      ].slice(0, 10));
    };
    const delay = () => 7000 + Math.random() * 5000;
    let handle;
    const schedule = () => {
      handle = setTimeout(() => { tick(); schedule(); }, delay());
    };
    schedule();
    return () => clearTimeout(handle);
  }, []);

  // ——— KPI ticker flashes ———
  const prevMetrics = useRef(metrics);
  const [flashKeys, setFlashKeys] = useState(new Set());
  useEffect(() => {
    const keys = new Set();
    ["onPlanPct", "loadsAtRisk", "actionableOpen", "customerLoadsAtRisk"].forEach(k => {
      if (prevMetrics.current[k] !== metrics[k]) keys.add(k);
    });
    if (keys.size > 0) {
      setFlashKeys(keys);
      const t = setTimeout(() => setFlashKeys(new Set()), 700);
      prevMetrics.current = metrics;
      return () => clearTimeout(t);
    }
    prevMetrics.current = metrics;
  }, [metrics]);

  // ——— Synthetic 14-day history feeding the KPI-card micro-sparklines ———
  const trends = useMemo(() => {
    const mk = (seed, current, drift, vol) => {
      let v = current - drift;
      const arr = [];
      for (let i = 0; i < 14; i++) {
        v += (Math.sin(seed + i * 0.7) * vol) + drift / 14;
        arr.push(Math.max(0, v));
      }
      arr[13] = current;
      return arr;
    };
    return {
      onPlan: mk(1.2, metrics.onPlanPct, 4, 2),
      atRisk: mk(3.1, metrics.loadsAtRisk, -6, 3),
    };
  }, [metrics]);

  // ——— Broad actions (w/ explainability payload for confirm modal) ———
  const broadActions = useMemo(() => {
    const topRegionsByShort = hotspots.slice(0, 3).map(h => h.region.code);
    const ediN = Math.max(0, Math.round(metrics.customerLoadsAtRisk * 0.42));
    const reallocN = Math.floor(metrics.surplusCapacity * 0.6);
    const reschedN = Math.round(metrics.loadsAtRisk * 0.3);
    return [
    {
      id: "launch-all",
      icon: "target",
      tone: "primary",
      title: "Sweep the full week",
      sub: "Launch agents for every open deficit & surplus across 7 days",
      count: metrics.actionableOpen,
      cta: "Launch " + metrics.actionableOpen,
      severity: "high",
      explain: {
        why: "Network has " + metrics.deficitCells + " deficit region-days and " + metrics.surplusCells + " surplus region-days across the current 7-day horizon. Sweeping now captures spot & contract capacity before the 14:00 CT tender cutoff, when rates historically rise 8–12%.",
        scope: [
          { k: "Agents to launch", v: metrics.actionableOpen + " agent" + (metrics.actionableOpen !== 1 ? "s" : "") },
          { k: "Loads to procure (est.)", v: "~" + metrics.loadsAtRisk + " loads" },
          { k: "Regions affected", v: topRegionsByShort.length > 0 ? topRegionsByShort.join(" · ") + " + " + (hotspots.length - 3) + " more" : "All regions" },
          { k: "Time horizon", v: "Days 1–7 (rolling)" },
        ],
        impact: [
          { k: "On-plan coverage", from: metrics.onPlanPct + "%", to: Math.min(99, metrics.onPlanPct + 6) + "%", tone: "good" },
          { k: "Loads at risk", from: metrics.loadsAtRisk, to: Math.max(0, Math.round(metrics.loadsAtRisk * 0.25)), tone: "good" },
          { k: "Projected spend", from: "—", to: "$" + (metrics.loadsAtRisk * 2100).toLocaleString() + " (+/- 6%)", tone: "neutral" },
          { k: "Margin bps (wk)", from: "—", to: "+18 bps", tone: "good" },
        ],
        risks: [
          "Agents auto-accept offers within configured rate bands; ~3% may exceed target by <4%.",
          "Irreversible once tenders are accepted — cancellation fees apply per lane contract.",
        ],
        reversible: "partial",
        auth: "Level 2 — Network Operations",
      },
      run: (e) => launchAll(e),
    },
    {
      id: "accept-edi",
      icon: "edi",
      tone: "accent",
      title: "Accept all EDI tenders",
      sub: "Inbound customer tenders matching open capacity — no spot exposure",
      count: ediN,
      cta: "Accept",
      severity: "medium",
      explain: {
        why: ediN + " inbound EDI tenders currently match surplus or deficit-with-coverage region-days. Accepting now protects committed customer OTP and avoids the 30-min EDI auto-reject that fires at 18:00 ET.",
        scope: [
          { k: "Tenders to accept", v: ediN + " loads" },
          { k: "Top customers", v: "Walmart · Kroger · Target" },
          { k: "Revenue captured", v: "$" + (ediN * 2450).toLocaleString() },
          { k: "Coverage window", v: "Today + 3 days" },
        ],
        impact: [
          { k: "Customer OTP (wk)", from: "94.2%", to: "96.1%", tone: "good" },
          { k: "Open capacity", from: metrics.surplusCapacity + " units", to: Math.max(0, metrics.surplusCapacity - ediN) + " units", tone: "neutral" },
          { k: "Spot market reliance", from: "—", to: "−" + Math.min(100, Math.round(ediN / Math.max(1, metrics.loadsAtRisk) * 100)) + "%", tone: "good" },
        ],
        risks: [
          "Locks in contract rates; any same-day spot upside is forfeited.",
          "A rejection after accept triggers a tender-performance penalty.",
        ],
        reversible: "no",
        auth: "Level 1 — Customer Manager",
      },
      run: () => {
        showToast("Accepted " + ediN + " EDI tenders · Walmart, Kroger, Target", ediN);
        logAction({ icon: "edi", source: "Customer Manager", title: "Accepted " + ediN + " EDI tenders", detail: "Week-wide bulk accept", count: ediN });
      },
    },
    {
      id: "reallocate",
      icon: "swap",
      tone: "success",
      title: "Brokerage → asset fleet",
      sub: "Pull brokerage loads in-house where surplus capacity matches",
      count: reallocN,
      cta: "Reallocate",
      severity: "medium",
      explain: {
        why: "Own-asset surplus of " + metrics.surplusCapacity + " units intersects with " + reallocN + " brokerage loads on matching lanes. Pulling in-house captures the broker margin directly and improves utilization on days where drivers would otherwise deadhead.",
        scope: [
          { k: "Loads to reallocate", v: reallocN + " loads" },
          { k: "Primary lanes", v: topRegionsByShort.slice(0, 2).join(" · ") || "Multiple" },
          { k: "Fleet utilization Δ", v: "+" + Math.min(14, Math.round(reallocN / 6)) + " pts" },
          { k: "Deadhead reduced", v: "~" + (reallocN * 42) + " mi" },
        ],
        impact: [
          { k: "Weekly margin", from: "—", to: "+$" + (reallocN * 180).toLocaleString(), tone: "good" },
          { k: "Asset utilization", from: "81%", to: Math.min(95, 81 + Math.round(reallocN / 8)) + "%", tone: "good" },
          { k: "Broker spend", from: "—", to: "−$" + (reallocN * 1420).toLocaleString(), tone: "good" },
          { k: "Driver HOS risk", from: "Low", to: "Low-Med", tone: "warn" },
        ],
        risks: [
          "Driver Hours-of-Service must be re-validated on 4% of reallocated loads.",
          "Broker relationship impact if repeated — review quarterly mix guideline.",
        ],
        reversible: "yes",
        auth: "Level 2 — Load Manager",
      },
      run: () => {
        showToast("Reallocated " + reallocN + " loads to asset fleet", reallocN);
        logAction({ icon: "swap", source: "Load Manager", title: "Reallocated " + reallocN + " brokerage loads", detail: "Surplus regions · margin +$" + (reallocN * 180).toLocaleString(), count: reallocN });
      },
    },
    {
      id: "reschedule",
      icon: "calendar",
      tone: "warning",
      title: "Smooth the week",
      sub: "Shift loads from spike days into adjacent surplus days (O/D fixed)",
      count: reschedN,
      cta: "Reschedule",
      severity: "high",
      explain: {
        why: "Two spike days (Tue/Thu) are running 18–22% over capacity while Wed/Fri sit 9% below target. Customer appointment windows allow ±1-day slack on " + reschedN + " loads without breaching service commitments.",
        scope: [
          { k: "Loads to move", v: reschedN + " loads" },
          { k: "Pickup window Δ", v: "±1 day" },
          { k: "Origin / Destination", v: "Unchanged" },
          { k: "Customer notice", v: "Auto-sent via EDI 990" },
        ],
        impact: [
          { k: "Peak day utilization", from: "118%", to: "102%", tone: "good" },
          { k: "Trough day utilization", from: "91%", to: "99%", tone: "good" },
          { k: "Spot exposure", from: metrics.loadsAtRisk + " loads", to: Math.max(0, metrics.loadsAtRisk - reschedN) + " loads", tone: "good" },
          { k: "Customer ack required", from: "—", to: Math.round(reschedN * 0.15) + " loads", tone: "warn" },
        ],
        risks: [
          "~15% of moves require manual customer confirmation (auto-escalated if no ack in 2h).",
          "Detention risk on 3 loads where receiver windows are tight.",
        ],
        reversible: "yes",
        auth: "Level 2 — Load Manager",
      },
      run: () => {
        showToast("Rescheduled " + reschedN + " loads across the week", reschedN);
        logAction({ icon: "calendar", source: "Load Manager", title: "Rescheduled " + reschedN + " loads", detail: "Smoothed week-wide pickup schedule", count: reschedN });
      },
    },
    {
      id: "escalate",
      icon: "bell",
      tone: "neutral",
      title: "Escalate to regional managers",
      sub: "Broadcast top hotspots to on-call managers with context",
      count: hotspots.slice(0, 3).length,
      cta: "Send",
      severity: "low",
      explain: {
        why: "Three regions are carrying deficit scores above the auto-escalate threshold (>150). Notifying on-call regional managers now gives them 2+ hours to source local capacity before the procurement window closes.",
        scope: [
          { k: "Recipients", v: hotspots.slice(0, 3).map(h => h.region.code).join(" · ") + " managers" },
          { k: "Channel", v: "Push + SMS + Teams" },
          { k: "Context attached", v: "Heatmap · open region-days · suggested sources" },
          { k: "Response SLA", v: "30 min acknowledge" },
        ],
        impact: [
          { k: "Time-to-human-review", from: "—", to: "< 30 min", tone: "good" },
          { k: "Local capacity unlocked (est.)", from: "—", to: "~12 loads", tone: "good" },
        ],
        risks: [
          "No direct action taken until a manager responds.",
        ],
        reversible: "yes",
        auth: "Level 1 — Any operator",
      },
      run: () => {
        showToast("Escalation sent to 3 regional managers", 3);
        logAction({ icon: "bell", source: "System", title: "Escalation broadcast sent", detail: hotspots.slice(0, 3).map(h => h.region.code).join(" · "), count: 3 });
      },
    },
    ];
  }, [metrics, hotspots]);

  // ——— Confirm flow state ———
  const [confirmAction, setConfirmAction] = useState(null);

  // ——— Hover tooltip for week-at-a-glance cells ———
  // Reuses the Balance Manager Tooltip so the Command Center heatmap gives
  // the same per-cell sourcing/capacity readout as the main matrix.
  const [hoverCell, setHoverCell] = useState(null);      // { regionId, day }
  const [hoverPos, setHoverPos] = useState({ x: 0, y: 0, cellLeft: 0 });
  const hoverLeaveTimer = useRef(null);
  const onDayCellEnter = (regionId, dayIdx, ev) => {
    clearTimeout(hoverLeaveTimer.current);
    const rect = ev.currentTarget.getBoundingClientRect();
    setHoverPos({ x: rect.right, y: rect.top, cellLeft: rect.left });
    setHoverCell({ regionId, day: dayIdx });
  };
  const onDayCellLeave = () => {
    clearTimeout(hoverLeaveTimer.current);
    hoverLeaveTimer.current = setTimeout(() => setHoverCell(null), 180);
  };
  const onTooltipEnter = () => clearTimeout(hoverLeaveTimer.current);
  const onTooltipLeave = () => {
    clearTimeout(hoverLeaveTimer.current);
    hoverLeaveTimer.current = setTimeout(() => setHoverCell(null), 120);
  };
  const hoverData = hoverCell && {
    cell: data.cells[hoverCell.regionId][hoverCell.day],
    region: data.regions.find(r => r.id === hoverCell.regionId),
    day: data.days[hoverCell.day],
    flow: data.flows?.[hoverCell.regionId]?.[hoverCell.day],
  };

  const openConfirm = (action) => setConfirmAction(action);
  const closeConfirm = () => { cancelHold(); setConfirmAction(null); };
  const executeConfirmed = (e) => {
    if (!confirmAction) return;
    const action = confirmAction;
    logAction({
      icon: "check",
      source: "Confirmation",
      title: "Approved · " + action.title,
      detail: action.explain.auth,
      count: action.count,
    });
    try { action.run(e); } catch (err) { console.error(err); }
    closeConfirm();
  };
  const { holdProgress, startHold, cancelHold } = useHoldToConfirm(executeConfirmed);

  // Current clock (live)
  const nowStr = new Date(now).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

  // Ring (donut) values
  const ringTotal = metrics.totalCells;
  const ringPct = metrics.totalCells > 0 ? (metrics.onPlan / metrics.totalCells) : 0;
  const ringR = 54;
  const ringC = 2 * Math.PI * ringR;

  const primaryAction = broadActions[0];
  const secondaryActions = broadActions.slice(1);

  return (
    <div className="cc-root cc-roomy">
      <FleetScopeBanner
        fleet={selectedFleet}
        count={data.regions.length}
        total={rawData.regions.length}
        noun="regions"
      />
      {/* Status bar */}
      <div className="cc-status-bar">
        <span className="cc-pulse"/>
        <div>
          <span className="cc-status-title">Network operational</span>
          <span className="cc-status-sub">· {data.meta.windowLabel} · {data.regions.length} of {data.meta.totalRegionsInNetwork} regions in view</span>
        </div>
        <div style={{flex: 1}}/>
        <span className="cc-status-chip ok"><Icon.check/> Optimizer solved</span>
        {metrics.actionableLaunched > 0 && (
          <span className="cc-status-chip"><Spinner/> {metrics.actionableLaunched} agents working</span>
        )}
        {metrics.actionableOpen > 0 && (
          <span className="cc-status-chip warn"><Icon.warn/> {metrics.actionableOpen} open gaps</span>
        )}
        {(dqCounts.dropped > 0 || dqCounts.warnings > 0) && (
          <span
            className="cc-data-quality-chip"
            onClick={() => setDqModalOpen(true)}
            title="Upstream data quality — click for detail"
          >
            <Icon.warn/>
            {dqCounts.dropped > 0 && <><span className="dq-drop">{dqCounts.dropped} dropped</span>{dqCounts.warnings > 0 && " · "}</>}
            {dqCounts.warnings > 0 && <span>{dqCounts.warnings} warning{dqCounts.warnings!==1?"s":""}</span>}
          </span>
        )}
        <span className="cc-status-sep">|</span>
        <span className="cc-status-time">{nowStr} ET</span>
      </div>

      {dqModalOpen && (
        <DataInaccuraciesModal
          rows={dataInaccuracies}
          regions={data.regions}
          days={data.days}
          onClose={() => setDqModalOpen(false)}
        />
      )}

      {/* Network Chat — LLM Q&A over platform data + propose_actions card */}
      <NetworkChat
        uiState={{
          tab: "command",
          selectedCell: selectedCell || null,
          expandedRegion: expandedRegion || null,
          lastAction: lastAction || null,
          launchedCellCount: launched ? launched.size : 0,
          fleetScope: selectedFleet ? selectedFleet.id : "all",
        }}
        actionHandlers={{
          launchAgent,
          launchDay,
          applyLaunches,
          acceptLoad,
        }}
      />

      {/* KPI strip */}
      <div className="cc-kpi-strip">
        <div className="cc-kpi-card" onClick={() => updateTweak("topTab", "balance")}>
          <div className="cc-kpi-head">
            <span className="cc-kpi-label">On-plan</span>
            <span className="cc-kpi-icon tone-success"><Icon.shield/></span>
          </div>
          <div className={"cc-kpi-value ok" + (flashKeys.has("onPlanPct") ? " tick" : "")}>
            {metrics.onPlanPct}<span className="unit">%</span>
          </div>
          <div className="cc-kpi-sub">
            {metrics.onPlan} of {metrics.totalCells} region-days
            <span className="cc-kpi-delta up">▲ 3pt</span>
          </div>
          <svg className="cc-kpi-spark" viewBox="0 0 100 28" preserveAspectRatio="none">
            <path d={sparkPath(trends.onPlan, 100, 28)} fill="none" stroke="var(--success)" strokeWidth="1.5"/>
          </svg>
        </div>

        <div className="cc-kpi-card" onClick={() => updateTweak("topTab", "balance")}>
          <div className="cc-kpi-head">
            <span className="cc-kpi-label">Loads at risk</span>
            <span className="cc-kpi-icon tone-danger"><Icon.warn/></span>
          </div>
          <div className={"cc-kpi-value danger" + (flashKeys.has("loadsAtRisk") ? " tick" : "")}>
            {metrics.loadsAtRisk}<span className="unit">loads</span>
          </div>
          <div className="cc-kpi-sub">
            Un-procured shortfall
            <span className="cc-kpi-delta down">▼ 12</span>
          </div>
          <svg className="cc-kpi-spark" viewBox="0 0 100 28" preserveAspectRatio="none">
            <path d={sparkPath(trends.atRisk, 100, 28)} fill="none" stroke="var(--danger)" strokeWidth="1.5"/>
          </svg>
        </div>

        <div className="cc-kpi-card" onClick={() => updateTweak("topTab", "customer")}>
          <div className="cc-kpi-head">
            <span className="cc-kpi-label">Customer coverage</span>
            <span className="cc-kpi-icon tone-accent"><Icon.users/></span>
          </div>
          <div className={"cc-kpi-value primary" + (flashKeys.has("customerLoadsAtRisk") ? " tick" : "")}>
            {metrics.customerLoadsAtRisk}<span className="unit">protected</span>
          </div>
          <div className="cc-kpi-sub">
            of {metrics.totalCustomerLoads} contracted loads
            <span className="cc-kpi-delta flat">● stable</span>
          </div>
          <svg className="cc-kpi-spark" viewBox="0 0 100 28" preserveAspectRatio="none">
            <path d={sparkPath([55, 58, 56, 61, 60, 63, 62, 65, 64, 66, 64, 67, 66, 68], 100, 28)} fill="none" stroke="var(--primary)" strokeWidth="1.5"/>
          </svg>
        </div>

        <div className="cc-kpi-card" onClick={() => updateTweak("topTab", "balance")}>
          <div className="cc-kpi-head">
            <span className="cc-kpi-label">Surplus capacity</span>
            <span className="cc-kpi-icon tone-primary"><Icon.truck/></span>
          </div>
          <div className="cc-kpi-value primary">
            {metrics.surplusCapacity}<span className="unit">drivers</span>
          </div>
          <div className="cc-kpi-sub">
            across {metrics.surplusCells} region-days
            <span className="cc-kpi-delta up">▲ 4</span>
          </div>
          <svg className="cc-kpi-spark" viewBox="0 0 100 28" preserveAspectRatio="none">
            <path d={sparkPath([10, 8, 11, 9, 12, 13, 11, 14, 12, 13, 15, 14, 16, metrics.surplusCapacity], 100, 28)} fill="none" stroke="var(--primary)" strokeWidth="1.5"/>
          </svg>
        </div>

        <div className="cc-kpi-card" onClick={() => updateTweak("topTab", "balance")}>
          <div className="cc-kpi-head">
            <span className="cc-kpi-label">Open actions</span>
            <span className="cc-kpi-icon tone-warning"><Icon.target/></span>
          </div>
          <div className={"cc-kpi-value warn" + (flashKeys.has("actionableOpen") ? " tick" : "")}>
            {metrics.actionableOpen}
          </div>
          <div className="cc-kpi-sub">
            {metrics.actionableLaunched} agents running
            {metrics.actionableLaunched > 0 && <span className="cc-feed-live-dot"/>}
          </div>
          <svg className="cc-kpi-spark" viewBox="0 0 100 28" preserveAspectRatio="none">
            <path d={sparkPath([22, 24, 26, 25, 28, 30, 32, 31, 30, 28, 26, 24, 22, metrics.actionableOpen], 100, 28)} fill="none" stroke="var(--warning)" strokeWidth="1.5"/>
          </svg>
        </div>
      </div>

      {/* ── HERO: Broad Actions ── */}
      <div className="cc-hero-actions">
        <div className="cc-hero-actions-head">
          <div>
            <div className="cc-hero-kicker"><Icon.bolt/> Broad Actions</div>
            <div className="cc-hero-headline">Move the network in one click</div>
            <div className="cc-hero-sub">Sweep, accept, reallocate, reschedule, or escalate across the full week.</div>
          </div>
          {primaryAction && primaryAction.count > 0 && (
            <button className="cc-hero-primary-btn" onClick={() => openConfirm(primaryAction)}>
              <Icon.target/>
              <span>{primaryAction.title}</span>
              <span className="cc-hero-primary-count">{primaryAction.count}</span>
            </button>
          )}
        </div>
        <div className="cc-hero-actions-grid">
          {secondaryActions.map(a => {
            const IconC = Icon[a.icon] || Icon.target;
            const disabled = a.count === 0;
            return (
              <button
                key={a.id}
                className={"cc-hero-action-tile tone-" + a.tone + (disabled ? " disabled" : "")}
                onClick={disabled ? undefined : () => openConfirm(a)}
                disabled={disabled}
              >
                <div className="cc-hero-action-top">
                  <div className={"cc-hero-action-icon tone-" + a.tone}><IconC/></div>
                  <span className={"cc-hero-action-count" + (disabled ? " zero" : "")}>{a.count}</span>
                </div>
                <div className="cc-hero-action-title">{a.title}</div>
                <div className="cc-hero-action-sub">{a.sub}</div>
                <div className="cc-hero-action-cta">
                  <span>{a.cta}</span>
                  <Icon.chevronR/>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Main 2-column grid (health + live feed) */}
      <div className="cc-main-grid">

        {/* CENTER — Network health hero + day strip + hotspots */}
        <div className="cc-panel cc-hero-panel">
          <div className="cc-panel-head">
            <Icon.globe style={{color:"var(--primary)"}}/>
            <span className="cc-panel-title">Network Health</span>
            <span className="cc-panel-sub">Mon 4/20 – Sun 4/26</span>
          </div>
          <div className="cc-panel-body">

            {/* Health summary ring + breakdown */}
            <div className="cc-health-summary">
              <div className="cc-ring">
                <svg width="128" height="128" viewBox="0 0 128 128">
                  <circle cx="64" cy="64" r={ringR} fill="none" stroke="var(--bg-subtle)" strokeWidth="12"/>
                  <circle
                    cx="64" cy="64" r={ringR}
                    fill="none"
                    stroke="var(--success)"
                    strokeWidth="12"
                    strokeLinecap="round"
                    strokeDasharray={`${ringC * ringPct} ${ringC}`}
                  />
                </svg>
                <div className="cc-ring-center">
                  <div>
                    <div className="cc-ring-big">{metrics.onPlanPct}<span style={{fontSize:14, color:'var(--text-mute)'}}>%</span></div>
                    <div className="cc-ring-lbl">On plan</div>
                  </div>
                </div>
              </div>
              <div className="cc-health-breakdown">
                <div className="cc-health-row">
                  <span className="sw" style={{background:"var(--success)"}}/>
                  <span className="lbl">On plan</span>
                  <span className="bar"><span className="bar-fill" style={{width: (metrics.onPlan / ringTotal * 100) + "%", background: "var(--success)"}}/></span>
                  <span className="val">{metrics.onPlan} / {ringTotal}</span>
                </div>
                <div className="cc-health-row">
                  <span className="sw" style={{background:"var(--danger)"}}/>
                  <span className="lbl">Deficit</span>
                  <span className="bar"><span className="bar-fill" style={{width: (metrics.deficitCells / ringTotal * 100) + "%", background: "var(--danger)"}}/></span>
                  <span className="val">{metrics.deficitCells} region-days</span>
                </div>
                <div className="cc-health-row">
                  <span className="sw" style={{background:"var(--primary)"}}/>
                  <span className="lbl">Surplus</span>
                  <span className="bar"><span className="bar-fill" style={{width: (metrics.surplusCells / ringTotal * 100) + "%", background: "var(--primary)"}}/></span>
                  <span className="val">{metrics.surplusCells} region-days</span>
                </div>
                <div className="cc-health-row">
                  <span className="sw" style={{background:"var(--warning)"}}/>
                  <span className="lbl">Agents on-task</span>
                  <span className="bar"><span className="bar-fill" style={{width: (metrics.actionableLaunched / Math.max(1, metrics.actionableOpen + metrics.actionableLaunched) * 100) + "%", background: "var(--warning)"}}/></span>
                  <span className="val">{metrics.actionableLaunched} / {metrics.actionableOpen + metrics.actionableLaunched}</span>
                </div>
              </div>
            </div>

            {/* Day strip mini heatmap */}
            <div className="cc-daystrip">
              <div className="cc-daystrip-head">
                <span>Week at a glance</span>
                <span>Hover a cell for detail · launch from the tooltip</span>
              </div>
              <div className="cc-daystrip-grid">
                {dayStrip.map(col => (
                  <div key={col.di} className="cc-day-col">
                    <div className="cc-day-col-head">
                      <span className="d">{col.d.label}</span>
                      <span className="dt">{col.d.date}</span>
                    </div>
                    <div className="cc-day-col-stack">
                      {col.cells.map((cell, ci) => {
                        const region = data.regions[ci];
                        return (
                          <div
                            key={ci}
                            className={"cc-day-cell " + cell.kind + (cell.small ? " small" : "") + (cell.launched ? " launched" : "")}
                            onMouseEnter={(e) => onDayCellEnter(region.id, col.di, e)}
                            onMouseLeave={onDayCellLeave}
                          />
                        );
                      })}
                    </div>
                    <div className={"cc-day-col-foot" + (col.gaps > col.launchedCt ? " warn" : col.gaps === 0 ? " ok" : "")}>
                      {col.gaps === 0 ? "✓" : `${col.gaps - col.launchedCt} open`}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Hotspots */}
            <div className="cc-hotspots">
              <div className="cc-hotspots-head">
                <span>Top hotspots — region × day</span>
                <span>Sorted by impact</span>
              </div>
              {hotspotCells.length === 0 && (
                <div className="cc-hotspot" style={{color:"var(--text-mute)"}}>
                  <div className="cc-hotspot-body">
                    <div className="cc-hotspot-name">No open hotspots</div>
                    <div className="cc-hotspot-meta">All region/day cells are on plan.</div>
                  </div>
                </div>
              )}
              {hotspotCells.map((h, i) => (
                <div
                  key={h.region.id + ":" + h.dayIdx}
                  className="cc-hotspot"
                  onClick={() => { updateTweak("topTab", "balance"); updateTweak("selectedDay", h.dayIdx); }}
                >
                  <div className={"cc-hotspot-rank" + (i < 3 ? " top" : "")}>{i + 1}</div>
                  <div className="cc-hotspot-body">
                    <div className="cc-hotspot-name">
                      {h.region.name}
                      {h.region.hub && <span className="hub-tag">HUB</span>}
                      <span style={{color:"var(--text-mute)",fontWeight:400,fontSize:12,marginLeft:6}}>· {h.day.full}</span>
                    </div>
                    <div className="cc-hotspot-meta">
                      {h.region.cluster}
                      {h.kind === "deficit" && (
                        <> · {h.shortCount} short · {h.committedShort} covered by customers</>
                      )}
                      {h.kind === "surplus" && (
                        <> · target {h.cell.target} / capacity {h.cell.balance}</>
                      )}
                      {h.launched && " · launched"}
                    </div>
                  </div>
                  <div className="cc-hotspot-metric">
                    <div className={"v" + (h.kind === "surplus" ? " surplus" : "")}>
                      {h.kind === "deficit" ? h.toProcure : "+" + h.surplus}
                    </div>
                    <div className="l">{h.kind === "deficit" ? "to procure" : "over"}</div>
                  </div>
                </div>
              ))}
            </div>

          </div>
        </div>

        {/* RIGHT — Live agent feed */}
        <div className="cc-panel">
          <div className="cc-panel-head">
            <Icon.bell style={{color:"var(--primary)"}}/>
            <span className="cc-panel-title">Activity</span>
            <span className="cc-feed-live-dot"/>
            <span className="cc-panel-sub">live</span>
          </div>
          <div className="cc-panel-body">
            {mergedFeed.length === 0 ? (
              <div className="cc-feed-empty">
                <div className="cc-feed-empty-icon"><Icon.bell/></div>
                Nothing yet — all quiet on the network.
              </div>
            ) : (
              <div className="cc-feed-list">
                {mergedFeed.map(item => {
                  const IconC = Icon[item.icon] || Icon.dot;
                  return (
                    <div key={item.id} className="cc-feed-item">
                      <div className={"cc-feed-dot " + item.dot}><IconC/></div>
                      <div className="cc-feed-body">
                        <div className="cc-feed-meta">
                          <span className={"cc-feed-source " + item.source}>
                            {item.source === "agent" ? "Agent"
                              : item.source === "customer" ? "Customer"
                              : item.source === "loads" ? "Loads"
                              : "System"}
                          </span>
                          <span className="cc-feed-time">{ago(item.ts, now)}</span>
                        </div>
                        <div className="cc-feed-title">{item.title}</div>
                        {item.detail && <div className="cc-feed-detail">{item.detail}</div>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Hover tooltip reused from Balance Manager ── */}
      {hoverData && (
        <Tooltip
          cell={hoverData.cell}
          region={hoverData.region}
          day={hoverData.day}
          flow={hoverData.flow}
          variant="combined"
          colorMode="redGreen"
          anchor={hoverPos}
          launched={isLaunched(hoverCell.regionId, hoverCell.day)}
          rec={
            cellStatus(hoverData.cell).kind === "surplus"
              ? buildSurplusRec(data, hoverCell.regionId, hoverCell.day)
              : null
          }
          onLaunch={() => launchAgent && launchAgent(hoverCell.regionId, hoverCell.day)}
          onMouseEnter={onTooltipEnter}
          onMouseLeave={onTooltipLeave}
        />
      )}

      {/* ── Single-page review + hold-to-confirm modal ── */}
      {confirmAction && (
        <ConfirmModal
          action={confirmAction}
          holdProgress={holdProgress}
          startHold={startHold}
          cancelHold={cancelHold}
          onCancel={closeConfirm}
          onExecuteClick={executeConfirmed}
        />
      )}
    </div>
  );
}

export { CommandCenter };
