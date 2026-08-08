"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { analyzeParsedSession, DEFAULT_SETTINGS, formatClock, makeDemoSession,
  type AnalysisSettings, type AwakeningCandidate, type Evidence, type SessionAnalysis } from "./lib/analysis";
import { parseSessionFiles, scanEdfFiles, type SessionFiles, type SignalSeries } from "./lib/edf";

type SessionPiece = { id: string; analysis: SessionAnalysis; source?: SessionFiles };
type LoadedSession = { id: string; label: string; analysis: SessionAnalysis; sourceGroups?: SessionFiles[]; sessionCount: number };

const causeLabels: Record<Evidence["type"], string> = {
  leak: "leak", "flow-limit": "flow limitation", "central-wobble": "central wobble",
  apnea: "apnea / pause", pressure: "pressure move", plms: "possible PLMS", unseen: "unseen / external",
};
const jewelColors: Record<Evidence["type"], string> = {
  leak: "#ffbb75", "flow-limit": "#f1dc79", "central-wobble": "#9172ff",
  apnea: "#ff6e55", pressure: "#8bc8ff", plms: "#e68ad8", unseen: "#82766f",
};
const causeOrder: Evidence["type"][] = ["leak", "flow-limit", "central-wobble", "apnea", "pressure", "plms", "unseen"];
const clockFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const shortClockFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const nightDateFormatter = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const chartDateFormatter = new Intl.DateTimeFormat(undefined, { year: "2-digit", month: "short", day: "numeric" });

function clockLabel(startTimeMs: number, seconds: number, short = false) {
  return (short ? shortClockFormatter : clockFormatter).format(startTimeMs + seconds * 1000);
}

function dateLabel(ms: number) {
  return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms);
}

function sleepDateKey(ms: number) {
  const shifted = new Date(ms - 12 * 60 * 60 * 1000);
  return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, "0")}-${String(shifted.getDate()).padStart(2, "0")}`;
}

function mergeSignal(pieces: SessionPiece[], channel: "flow" | "leak" | "flowLimit" | "pressure", startTimeMs: number, durationSec: number): SignalSeries | undefined {
  const available = pieces.flatMap((piece) => {
    const series = piece.analysis[channel]; return series ? [{ series, startTimeMs: piece.analysis.startTimeMs }] : [];
  });
  if (!available.length) return undefined;
  const sourceRate = available[0].series.sampleRate;
  const sampleRate = channel === "flow" ? Math.min(2, sourceRate) : sourceRate;
  const values = new Float32Array(Math.ceil(durationSec * sampleRate)); values.fill(Number.NaN);
  for (const source of available) {
    const offset = Math.max(0, Math.round((source.startTimeMs - startTimeMs) / 1000 * sampleRate));
    const outputLength = Math.min(values.length - offset, Math.ceil(source.series.values.length / source.series.sampleRate * sampleRate));
    for (let output = 0; output < outputLength; output++) {
      const from = Math.floor(output / sampleRate * source.series.sampleRate);
      const to = Math.max(from + 1, Math.min(source.series.values.length, Math.ceil((output + 1) / sampleRate * source.series.sampleRate)));
      let sum = 0, count = 0;
      for (let input = from; input < to; input++) if (Number.isFinite(source.series.values[input])) { sum += source.series.values[input]; count++; }
      if (count) values[offset + output] = sum / count;
    }
  }
  return { ...available[0].series, sampleRate, values };
}

function combineNight(pieces: SessionPiece[], key: string): LoadedSession {
  const sorted = [...pieces].sort((a, b) => a.analysis.startTimeMs - b.analysis.startTimeMs);
  const startTimeMs = sorted[0].analysis.startTimeMs;
  const endTimeMs = Math.max(...sorted.map((piece) => piece.analysis.startTimeMs + piece.analysis.durationSec * 1000));
  const durationSec = (endTimeMs - startTimeMs) / 1000;
  const offset = (piece: SessionPiece) => (piece.analysis.startTimeMs - startTimeMs) / 1000;
  const flow = mergeSignal(sorted, "flow", startTimeMs, durationSec)!;
  const finalPiece = sorted.at(-1)!;
  const finalAwakeningSec = finalPiece.analysis.finalAwakeningSec === undefined ? undefined : offset(finalPiece) + finalPiece.analysis.finalAwakeningSec;
  const candidates = sorted.flatMap((piece) => piece.analysis.candidates.map((candidate) => ({ ...candidate,
    id: `${piece.id}-${candidate.id}`, timeSec: candidate.timeSec + offset(piece),
    terminalAwake: piece === finalPiece && candidate.terminalAwake,
    reason: piece === finalPiece && candidate.terminalAwake ? `${candidate.reason}; no stable sleeping morphology returned before mask-off` : candidate.reason })))
    .filter((candidate) => finalAwakeningSec === undefined || candidate.timeSec <= finalAwakeningSec)
    .sort((a, b) => a.timeSec - b.timeSec);
  return {
    id: key,
    label: nightDateFormatter.format(startTimeMs),
    sessionCount: sorted.length,
    sourceGroups: sorted.flatMap((piece) => piece.source ? [piece.source] : []),
    analysis: {
      startTimeMs, durationSec, flow,
      leak: mergeSignal(sorted, "leak", startTimeMs, durationSec),
      flowLimit: mergeSignal(sorted, "flowLimit", startTimeMs, durationSec),
      pressure: mergeSignal(sorted, "pressure", startTimeMs, durationSec),
      breaths: [],
      resonantSegments: sorted.flatMap((piece) => piece.analysis.resonantSegments.map((segment) => ({ ...segment, startSec: segment.startSec + offset(piece), endSec: segment.endSec + offset(piece) }))),
      candidates, annotations: [], finalAwakeningSec,
    },
  };
}

function groupNights(pieces: SessionPiece[]): LoadedSession[] {
  const groups = new Map<string, SessionPiece[]>();
  for (const piece of pieces) { const key = sleepDateKey(piece.analysis.startTimeMs); groups.set(key, [...(groups.get(key) ?? []), piece]); }
  return [...groups.entries()].map(([key, group]) => combineNight(group, key)).sort((a, b) => a.analysis.startTimeMs - b.analysis.startTimeMs);
}

function Timeline({ analysis, selected, onSelect }: {
  analysis: SessionAnalysis; selected?: string; onSelect: (candidate: AwakeningCandidate) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current, wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    let lastWidth = 0, lastDpr = 0, frame = 0;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1, width = Math.max(320, wrap.clientWidth), height = 272;
      if (width === lastWidth && dpr === lastDpr && canvas.width) return;
      lastWidth = width; lastDpr = dpr;
      canvas.width = width * dpr; canvas.height = height * dpr; canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
      const ctx = canvas.getContext("2d"); if (!ctx) return; ctx.scale(dpr, dpr); ctx.clearRect(0, 0, width, height);
      const left = 42, right = 16, top = 20, bottom = 32, plotW = width - left - right, plotH = height - top - bottom;
      ctx.fillStyle = "#0c1211"; ctx.fillRect(left, top, plotW, plotH);
      ctx.strokeStyle = "rgba(219,232,224,.09)"; ctx.lineWidth = 1;
      for (let i = 0; i <= 5; i++) { const x = left + plotW * i / 5; ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + plotH); ctx.stroke(); }
      for (let i = 0; i <= 4; i++) { const y = top + plotH * i / 4; ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + plotW, y); ctx.stroke(); }
      for (const segment of analysis.resonantSegments) {
        const x = left + segment.startSec / analysis.durationSec * plotW, w = (segment.endSec - segment.startSec) / analysis.durationSec * plotW;
        ctx.fillStyle = "rgba(145, 114, 255, .17)"; ctx.fillRect(x, top, Math.max(2, w), plotH);
      }
      const flow = analysis.flow.values, rate = analysis.flow.sampleRate, center = top + plotH * .44, flowHeight = plotH * .33;
      const sample: number[] = []; for (let i = 0; i < flow.length; i += Math.max(1, Math.floor(flow.length / 4000))) if (Number.isFinite(flow[i])) sample.push(Math.abs(flow[i]));
      sample.sort((a, b) => a - b); const scale = sample[Math.floor(sample.length * .97)] || 1;
      ctx.strokeStyle = "#9de4bd"; ctx.lineWidth = 1; ctx.beginPath();
      for (let px = 0; px < plotW; px++) {
        const from = Math.floor(px / plotW * flow.length), to = Math.max(from + 1, Math.floor((px + 1) / plotW * flow.length));
        let min = Infinity, max = -Infinity; for (let i = from; i < to; i++) { min = Math.min(min, flow[i]); max = Math.max(max, flow[i]); }
        if (!Number.isFinite(min) || !Number.isFinite(max)) continue;
        const x = left + px, y1 = center - Math.max(-1, Math.min(1, max / scale)) * flowHeight, y2 = center - Math.max(-1, Math.min(1, min / scale)) * flowHeight;
        ctx.moveTo(x, y1); ctx.lineTo(x, y2);
      }
      ctx.stroke();
      if (analysis.leak) {
        const leak = analysis.leak.values, baseY = top + plotH - 8, leakH = plotH * .18;
        ctx.strokeStyle = "#ffbb75"; ctx.lineWidth = 1.4; ctx.beginPath();
        for (let px = 0; px < plotW; px++) {
          const index = Math.min(leak.length - 1, Math.floor(px / plotW * leak.length));
          const y = baseY - Math.min(1, Math.max(0, leak[index]) / 40) * leakH;
          if (px === 0) ctx.moveTo(left, y); else ctx.lineTo(left + px, y);
        }
        ctx.stroke();
      }
      for (const candidate of analysis.candidates) {
        const x = left + candidate.timeSec / analysis.durationSec * plotW, active = selected === candidate.id;
        ctx.strokeStyle = active ? "#ffffff" : "#ff6e55"; ctx.lineWidth = active ? 2 : 1.3; ctx.setLineDash(active ? [] : [4, 4]);
        ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + plotH); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = active ? "#ffffff" : "#ff6e55"; ctx.beginPath(); ctx.arc(x, top + 8, active ? 5 : 3.5, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = "#84928b"; ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace"; ctx.textAlign = "center";
      for (let i = 0; i <= 5; i++) { const sec = analysis.durationSec * i / 5; ctx.fillText(clockLabel(analysis.startTimeMs, sec, true), left + plotW * i / 5, height - 10); }
      ctx.textAlign = "left"; ctx.fillStyle = "#9de4bd"; ctx.fillText("FLOW", 7, top + 10); ctx.fillStyle = "#ffbb75"; ctx.fillText("LEAK", 7, top + plotH - 8);
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw); };
    draw(); const observer = new ResizeObserver(schedule); observer.observe(wrap);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [analysis, selected]);

  function handleClick(event: React.MouseEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect(), left = 42, right = 16;
    const sec = Math.max(0, Math.min(1, (event.clientX - rect.left - left) / (rect.width - left - right))) * analysis.durationSec;
    const nearest = [...analysis.candidates].sort((a, b) => Math.abs(a.timeSec - sec) - Math.abs(b.timeSec - sec))[0];
    if (nearest && Math.abs(nearest.timeSec - sec) < analysis.durationSec * .035) onSelect(nearest);
  }
  return <div className="timeline" ref={wrapRef}><canvas ref={canvasRef} onClick={handleClick} aria-label="Session flow overview with candidate awakening markers" /></div>;
}

function CandidateCard({ candidate, startTimeMs, active, onClick }: { candidate: AwakeningCandidate; startTimeMs: number; active: boolean; onClick: () => void }) {
  return <button className={`candidate ${active ? "active" : ""}`} onClick={onClick}>
    <span className="candidate-time">{clockLabel(startTimeMs, candidate.timeSec, true)}</span>
    <span className={`cause cause-${candidate.topCause}`}>{causeLabels[candidate.topCause]}</span>
    <span className="candidate-confidence">{formatClock(candidate.durationSec)}</span>
    <strong>{candidate.evidence[0].label}</strong>
    <span>{candidate.reason}</span>
  </button>;
}

function NightLoadChart({ nights, selected, onSelect }: { nights: LoadedSession[]; selected: number; onSelect: (index: number) => void }) {
  const maxTotal = Math.max(60, ...nights.map((night) => night.analysis.candidates.reduce((sum, candidate) => sum + candidate.durationSec, 0)));
  return <section className="night-load"><div className="night-load-head"><div><span>Across-night view</span><strong>Wake load by night</strong></div>
    <p>Shared duration scale · color = leading precursor · hover for exact values.</p></div>
    <div className="night-load-rows">{nights.map((night, index) => {
      const total = night.analysis.candidates.reduce((sum, candidate) => sum + candidate.durationSec, 0);
      return <button key={night.id} className={selected === index ? "active" : ""} onClick={() => onSelect(index)}>
        <span className="night-label">{night.label}<small>{night.sessionCount} session{night.sessionCount === 1 ? "" : "s"}</small></span>
        <span className="jewel-track">{night.analysis.candidates.map((candidate) => <i key={candidate.id}
          style={{ flex: `0 0 ${candidate.durationSec / maxTotal * 100}%`, minWidth: 4, maxWidth: "none", background: jewelColors[candidate.topCause], boxShadow: "none" }}
          role="img" aria-label={`${causeLabels[candidate.topCause]}, ${formatClock(candidate.durationSec)}, at ${clockLabel(night.analysis.startTimeMs, candidate.timeSec)}`}
          title={`${causeLabels[candidate.topCause]} · ${formatClock(candidate.durationSec)} at ${clockLabel(night.analysis.startTimeMs, candidate.timeSec)}`} />)}</span>
        <span className="night-total"><b>{night.analysis.candidates.length}</b><small>{Math.round(total / 60)} min</small></span>
      </button>;
    })}</div></section>;
}

function CauseKey() {
  return <div className="cause-key" aria-label="Awakening cause color key"><strong>Leading precursor</strong>
    {causeOrder.map((type) => <span key={type}><i style={{ background: jewelColors[type] }} />{causeLabels[type]}</span>)}
    <span><i className="duration-key" />awake-like duration</span></div>;
}

function LongitudinalChart({ nights, selected, onSelect }: { nights: LoadedSession[]; selected: number; onSelect: (index: number) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null), wrapRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1), [focus, setFocus] = useState(0);
  const totals = useMemo(() => nights.map((night) => {
    const byCause = Object.fromEntries(causeOrder.map((type) => [type, 0])) as Record<Evidence["type"], number>;
    for (const candidate of night.analysis.candidates) byCause[candidate.topCause]++;
    return { count: night.analysis.candidates.length,
      minutes: night.analysis.candidates.reduce((sum, candidate) => sum + candidate.durationSec, 0) / 60, byCause };
  }), [nights]);
  const maxZoom = Math.max(1, Math.min(24, Math.ceil(nights.length / 7))), effectiveZoom = Math.min(zoom, maxZoom);
  const visibleCount = Math.max(1, Math.min(nights.length, Math.ceil(nights.length / effectiveZoom)));
  const effectiveFocus = Math.min(focus, nights.length - 1);
  const windowStart = Math.max(0, Math.min(nights.length - visibleCount, effectiveFocus - Math.floor(visibleCount / 2)));
  const viewTotals = useMemo(() => totals.slice(windowStart, windowStart + visibleCount), [totals, windowStart, visibleCount]);
  const viewNights = useMemo(() => nights.slice(windowStart, windowStart + visibleCount), [nights, windowStart, visibleCount]);
  const selectedInView = selected - windowStart;
  useEffect(() => {
    const canvas = canvasRef.current, wrap = wrapRef.current; if (!canvas || !wrap || !viewTotals.length) return;
    let lastWidth = 0, lastDpr = 0, frame = 0;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1, width = Math.max(320, wrap.clientWidth), height = 252;
      if (width === lastWidth && dpr === lastDpr && canvas.width) return; lastWidth = width; lastDpr = dpr;
      canvas.width = width * dpr; canvas.height = height * dpr; canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
      const ctx = canvas.getContext("2d"); if (!ctx) return; ctx.scale(dpr, dpr); ctx.clearRect(0, 0, width, height);
      const left = 48, right = 54, top = 18, bottom = 38, plotW = width - left - right, plotH = height - top - bottom;
      const largestCount = Math.max(1, ...viewTotals.map((point) => point.count));
      const maxCount = Math.max(4, Math.ceil(largestCount / 4) * 4), maxMinutes = Math.max(1, ...viewTotals.map((point) => point.minutes));
      const x = (index: number) => viewTotals.length === 1 ? left + plotW / 2 : left + index / (viewTotals.length - 1) * plotW;
      ctx.fillStyle = "#0c1211"; ctx.fillRect(left, top, plotW, plotH); ctx.font = "10px ui-monospace, SFMono-Regular, Consolas, monospace";
      for (let step = 0; step <= 4; step++) {
        const y = top + plotH * step / 4; ctx.strokeStyle = "rgba(219,232,224,.09)"; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + plotW, y); ctx.stroke(); ctx.fillStyle = "#84928b"; ctx.textBaseline = "middle";
        ctx.textAlign = "right"; ctx.fillText(String(Math.round(maxCount * (4 - step) / 4)), left - 8, y);
        ctx.textAlign = "left"; ctx.fillText(`${Math.round(maxMinutes * (4 - step) / 4)}m`, left + plotW + 8, y);
      }
      const slot = viewTotals.length > 1 ? plotW / (viewTotals.length - 1) : plotW, barWidth = Math.max(2, Math.min(16, slot * .46));
      if (selectedInView >= 0 && selectedInView < viewTotals.length) { const band = Math.max(8, Math.min(28, plotW / viewTotals.length));
        ctx.fillStyle = "rgba(219,232,224,.055)"; ctx.fillRect(x(selectedInView) - band / 2, top, band, plotH); }
      viewTotals.forEach((point, index) => {
        let stacked = 0;
        for (const type of causeOrder) {
          const count = point.byCause[type]; if (!count) continue;
          const segmentH = count / maxCount * plotH, y = top + plotH - (stacked + count) / maxCount * plotH;
          ctx.fillStyle = jewelColors[type]; ctx.fillRect(x(index) - barWidth / 2, y, barWidth, segmentH);
          if (barWidth >= 5 && segmentH >= 3) { ctx.strokeStyle = "rgba(9,14,13,.72)"; ctx.lineWidth = 1;
            ctx.strokeRect(x(index) - barWidth / 2, y…503 tokens truncated…   const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left - left) / Math.max(1, rect.width - left - right)));
    onSelect(windowStart + (viewTotals.length === 1 ? 0 : Math.round(fraction * (viewTotals.length - 1)))); }
  const current = totals[selected];
  const breakdown = current ? causeOrder.filter((type) => current.byCause[type]).map((type) => `${causeLabels[type]} ${current.byCause[type]}`).join(" · ") : "";
  const windowDate = (index: number) => nightDateFormatter.format(viewNights[index].analysis.startTimeMs);
  return <section className="longitudinal"><div className="longitudinal-head"><div><span>Longitudinal</span><strong>Suspected awakenings + awake-like time</strong></div>
    <div className="longitudinal-controls"><label><span>Zoom {effectiveZoom}× · {visibleCount} nights</span>
      <input type="range" min="1" max={maxZoom} step="1" value={effectiveZoom} onChange={(event) => setZoom(Number(event.target.value))} disabled={maxZoom === 1} /></label>
      <label><span>Window {windowDate(0)}–{windowDate(viewNights.length - 1)}</span>
        <input type="range" min="0" max={Math.max(0, nights.length - 1)} step="1" value={effectiveFocus} onChange={(event) => setFocus(Number(event.target.value))} disabled={visibleCount === nights.length} /></label></div></div>
    <div className="longitudinal-canvas" ref={wrapRef}><canvas ref={canvasRef} onClick={handleClick} aria-label="Absolute nightly suspected awakening counts shown as cause-stacked bars and total estimated awake-like minutes shown as a line" /></div>
    {current && <div className="longitudinal-breakdown">{breakdown || "no suspected awakenings"}</div>}
    {current && <div className="longitudinal-selection"><span>{nights[selected].label}</span><b>{current.count} suspected · {Math.round(current.minutes)} min total</b></div>}
  </section>;
}

function SettingsPanel({ settings, setSettings, onApply, canApply }: {
  settings: AnalysisSettings; setSettings: React.Dispatch<React.SetStateAction<AnalysisSettings>>; onApply: () => void; canApply: boolean;
}) {
  const field = (key: keyof AnalysisSettings, label: string, min: number, max: number, step: number, suffix = "") =>
    <label className="setting"><span>{label}<output>{settings[key]}{suffix}</output></span>
      <input type="range" min={min} max={max} step={step} value={settings[key]}
        onChange={(event) => setSettings((current) => ({ ...current, [key]: Number(event.target.value) }))} /></label>;
  return <details className="settings-panel">
    <summary><span>Detector controls</span><span className="summary-hint">tune, then re-run</span></summary>
    <div className="settings-grid">
      {field("sensitivity", "Wake sensitivity", .55, 1.65, .05, "×")}
      {field("lookbackSec", "Cause lookback", 60, 360, 30, " s")}
      {field("mergeSec", "Candidate merge gap", 45, 180, 15, " s")}
      {field("leakThreshold", "Leak evidence", 12, 40, 1, " L/min")}
      {field("flowLimitThreshold", "Flow-limit evidence", .05, .8, .05)}
    </div>
    <details className="personal-filter"><summary>Personal resonant-breathing filter</summary><div>
      {field("resonanceRateMin", "Rate floor", 3.5, 6, .1, " bpm")}
      {field("resonanceRateMax", "Rate ceiling", 6, 10, .1, " bpm")}
      {field("resonancePeriodCv", "Timing CV", .04, .25, .01)}
      {field("resonanceAmplitudeCv", "Amplitude CV", .08, .35, .01)}
    </div></details>
    <div className="settings-actions"><button onClick={onApply} disabled={!canApply}>Re-run loaded EDFs</button>
      <span>Changes apply to every source session, then nights are recombined.</span></div>
  </details>;
}

export default function MonkeAwake() {
  const [sessions, setSessions] = useState<LoadedSession[]>([]), [selectedSession, setSelectedSession] = useState(0);
  const [selectedCandidate, setSelectedCandidate] = useState<string>(), [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [status, setStatus] = useState("Waiting for ResMed EDFs"), [busy, setBusy] = useState(false), [discarded, setDiscarded] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null);
  useEffect(() => { folderInput.current?.setAttribute("webkitdirectory", ""); folderInput.current?.setAttribute("directory", ""); }, []);
  const current = sessions[selectedSession]?.analysis;
  const candidate = current?.candidates.find((item) => item.id === selectedCandidate) ?? current?.candidates[0];
  useEffect(() => {
    const candidates = sessions[selectedSession]?.analysis.candidates ?? [];
    setSelectedCandidate((previous) => previous && candidates.some((item) => item.id === previous) ? previous : candidates[0]?.id);
  }, [selectedSession, sessions]);

  async function loadFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList); if (!files.length) return; setBusy(true); setSessions([]); setSelectedSession(0); setDiscarded(0);
    try {
      setStatus(`Reading headers from ${files.length.toLocaleString()} files…`);
      const groups = await scanEdfFiles(files, (done, total) => setStatus(`Reading EDF headers ${done}/${total}…`));
      const kept = groups.filter((group) => !group.discarded); setDiscarded(groups.length - kept.length);
      const nights: LoadedSession[] = [];
      let pending: SessionPiece[] = [], pendingKey = "", successfulSessions = 0;
      for (let index = 0; index < kept.length; index++) {
        const group = kept[index], key = sleepDateKey(group.startTimeMs);
        if (pending.length && key !== pendingKey) {
          nights.push(combineNight(pending, pendingKey)); pending = [];
          if (nights.length % 3 === 0) setSessions([...nights]);
        }
        pendingKey = key; setStatus(`Eco analysis ${index + 1}/${kept.length} · ${nights.length} night${nights.length === 1 ? "" : "s"} ready…`);
        try {
          const parsed = await parseSessionFiles(group), analysis = analyzeParsedSession(parsed, settings);
          pending.push({ id: group.id, analysis, source: group }); successfulSessions++;
        } catch { /* Keep processing other sessions when one EDF is malformed. */ }
        await new Promise<void>((resolve) => window.setTimeout(resolve, 75));
      }
      if (pending.length) nights.push(combineNight(pending, pendingKey));
      setSessions(nights);
      setStatus(successfulSessions ? `${nights.length} night${nights.length === 1 ? "" : "s"} / ${successfulSessions} session${successfulSessions === 1 ? "" : "s"} ready` : "No eligible ResMed flow sessions found");
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not read these files"); }
    finally { setBusy(false); }
  }

  function loadDemo() { setSessions(groupNights([{ id: "demo", analysis: makeDemoSession() }])); setSelectedSession(0); setDiscarded(1); setStatus("Synthetic night ready"); }
  async function reanalyze() {
    setBusy(true); const rebuilt: LoadedSession[] = []; let count = 0;
    try {
      for (let nightIndex = 0; nightIndex < sessions.length; nightIndex++) {
        const night = sessions[nightIndex], pieces: SessionPiece[] = [];
        for (let sourceIndex = 0; sourceIndex < (night.sourceGroups ?? []).length; sourceIndex++) {
          const source = night.sourceGroups![sourceIndex];
          setStatus(`Eco re-analysis · night ${nightIndex + 1}/${sessions.length}…`);
          const parsed = await parseSessionFiles(source), analysis = analyzeParsedSession(parsed, settings);
          pieces.push({ id: `${night.id}-${sourceIndex}`, source, analysis }); count++;
          await new Promise<void>((resolve) => window.setTimeout(resolve, 75));
        }
        if (pieces.length) rebuilt.push(combineNight(pieces, night.id));
        if (rebuilt.length % 3 === 0) setSessions([...rebuilt]);
      }
      setSessions(rebuilt); setStatus(`Re-ran ${count} session(s) across ${rebuilt.length} night(s)`);
    } finally { setBusy(false); }
  }
  const totalCandidates = useMemo(() => sessions.reduce((sum, session) => sum + session.analysis.candidates.length, 0), [sessions]);
  const totalCandidateMinutes = useMemo(() => sessions.reduce((sum, session) => sum + session.analysis.candidates.reduce((inner, candidate) => inner + candidate.durationSec, 0), 0) / 60, [sessions]);
  const sourceSessions = useMemo(() => sessions.reduce((sum, night) => sum + night.sessionCount, 0), [sessions]);

  return <main>
    <header className="masthead"><a className="brand" href="#top"><span className="brand-mark">MW</span><span>MONKE / WAKE</span></a>
      <div className="status-line"><span className={`status-dot ${busy ? "working" : sessions.length ? "ready" : ""}`} />{status}</div>
      <div className="privacy">LOCAL ONLY <span>Raw EDF never leaves this tab</span></div></header>

    <section className="hero" id="top"><div className="eyebrow">A breath morphology workbench <span>ResMed EDF</span></div>
      <h1>Okay, but <em>why</em> is<br />monke awake?</h1>
      <p className="hero-copy">Find sustained shifts into awake-like breathing, then look backward for circuit-visible suspects. “Sleep-wake junk” becomes the signal, not the trash.</p>
      <div className="hero-actions"><button className="primary" onClick={() => folderInput.current?.click()} disabled={busy}>Choose ResMed folder</button>
        <button onClick={() => fileInput.current?.click()} disabled={busy}>Choose EDF files</button><button className="text-button" onClick={loadDemo} disabled={busy}>Try synthetic night</button></div>
      <input ref={folderInput} className="hidden-input" type="file" multiple onChange={(e) => e.target.files && loadFiles(e.target.files)} />
      <input ref={fileInput} className="hidden-input" type="file" accept=".edf" multiple onChange={(e) => e.target.files && loadFiles(e.target.files)} />
      <div className="rule-strip"><span><b>01</b> sessions &lt; 30 min discarded</span><span><b>02</b> sessions combined by sleep night</span>
        <span><b>03</b> awakenings stay hypotheses</span><span><b>04</b> unseen is a real answer</span></div>
    </section>

    {sessions.length ? <section className="workbench">
      <div className="section-heading"><div><span className="kicker">Loaded analysis</span><h2>Night map</h2></div>
        <div className="metrics"><div><strong>{sessions.length}</strong><span>sleep nights</span></div><div><strong>{sourceSessions}</strong><span>sessions combined</span></div>
          <div><strong>{totalCandidates}</strong><span>wake candidates</span></div><div><strong>{Math.round(totalCandidateMinutes)}</strong><span>candidate min</span></div></div></div>
      <aside className="arousal-guardrail"><strong>Interpretation</strong><span>This tool identifies breathing-pattern transitions that resemble wakefulness; it does not score cortical arousals.</span></aside>
      <CauseKey />
      <LongitudinalChart nights={sessions} selected={selectedSession} onSelect={setSelectedSession} />
      <NightLoadChart nights={sessions} selected={selectedSession} onSelect={setSelectedSession} />
      <nav className="session-tabs" aria-label="Loaded nights">{sessions.map((session, index) =>
        <button key={session.id} className={index === selectedSession ? "active" : ""} onClick={() => setSelectedSession(index)}>
          <span>{String(index + 1).padStart(2, "0")}</span>{session.label}<b>{session.analysis.candidates.length}</b></button>)}</nav>
      {current && <><div className="chart-card"><div className="chart-head"><div><span>FULL SESSION / FLOW + LEAK</span>
          <strong>{dateLabel(current.startTimeMs)} · {formatClock(current.durationSec)}</strong></div><div className="legend"><i className="flow-key" />flow<i className="leak-key" />leak<i className="wake-key" />wake candidate<i className="resonant-key" />personal exclusion</div></div>
        <Timeline analysis={current} selected={candidate?.id} onSelect={(item) => setSelectedCandidate(item.id)} /></div>
        <div className="review-grid"><aside className="candidate-list"><div className="panel-title"><span>Candidate awakenings</span><b>{current.candidates.length}</b></div>
          {current.candidates.length ? current.candidates.map((item) => <CandidateCard key={item.id} candidate={item} startTimeMs={current.startTimeMs} active={candidate?.id === item.id} onClick={() => setSelectedCandidate(item.id)} />)
            : <div className="empty-small"><strong>No candidates crossed the current threshold.</strong><span>Turn up wake sensitivity or inspect a different session.</span></div>}</aside>
          <section className="inspection">{candidate ? <><div className="inspection-head"><div><span>Candidate {clockLabel(current.startTimeMs, candidate.timeSec)} · est. span {formatClock(candidate.durationSec)}</span><h3>{candidate.evidence[0].label}</h3></div>
              <div className="confidence-ring" style={{ "--confidence": `${candidate.confidence * 360}deg` } as React.CSSProperties}><span>{Math.round(candidate.confidence * 100)}%</span></div></div>
            <p className="reason">{candidate.reason}.</p>
            <div className="feature-grid">{Object.entries(candidate.featureShift).map(([key, value]) => <div key={key}><span>{key}</span><b>{value.toFixed(1)}<small> robust z</small></b></div>)}</div>
            <div className="evidence-title"><span>Backtrace · prior {settings.lookbackSec}s</span><small>ordered by strength</small></div>
            <div className="evidence-stack">{candidate.evidence.map((item) => <article key={`${item.type}-${item.label}`}><div className={`evidence-icon evidence-${item.type}`} />
              <div><strong>{item.label}</strong><p>{item.detail}</p></div><div className="strength"><span style={{ width: `${item.strength * 100}%` }} /><small>{Math.round(item.strength * 100)}</small></div></article>)}</div>
          </> : <div className="empty-inspection"><span>NO MARKER SELECTED</span><h3>The circuit has nothing to explain yet.</h3><p>Choose another session or adjust the detector.</p></div>}</section></div></>}
      <SettingsPanel settings={settings} setSettings={setSettings} onApply={reanalyze} canApply={sessions.some((session) => session.sourceGroups?.length)} />
    </section> : <section className="empty-state" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); loadFiles(event.dataTransfer.files); }}>
      <div className="empty-orbit"><span>DROP</span><b>EDF</b><small>HERE</small></div><div><span className="kicker">Nothing loaded</span><h2>Bring the phat dataset.</h2>
        <p>Drop a DATALOG folder or select individual BRP, PLD, and EVE files. Sessions shorter than 30 minutes disappear first; surviving sessions are combined into noon-to-noon sleep nights.</p></div></section>}

    <section className="method"><div><span className="kicker">Current working model / v0.1</span><h2>Explainable by construction.</h2></div>
      <div className="method-steps"><article><b>1</b><h3>Establish local normal</h3><p>Breath timing, amplitude, duty cycle, and inspiratory shape are compared against the immediately preceding stable breaths.</p></article>
        <article><b>2</b><h3>Find the directional shift</h3><p>A candidate needs a sustained rise in irregularity—the direction expected for sleep-to-wake, not just any morphology change.</p></article>
        <article><b>3</b><h3>Estimate episode span</h3><p>After each transition, the detector follows morphology until rhythm and variability return toward the local sleeping baseline.</p></article>
        <article><b>4</b><h3>Walk backward</h3><p>Leak, flow limitation, central waxing/waning, event flags, long pauses, and pressure movement compete as precursor evidence.</p></article></div></section>
    <footer><span>MONKE / WAKE · exploratory research tool</span><span>Not medical advice. Definitely not a sleep staging device.</span></footer>
  </main>;
}
