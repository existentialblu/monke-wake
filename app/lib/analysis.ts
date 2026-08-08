import type { EdfAnnotation, ParsedEdf, SignalSeries } from "./edf";

export interface AnalysisSettings {
  sensitivity: number; lookbackSec: number; mergeSec: number; minAwakeSec: number;
  resonanceRateMin: number; resonanceRateMax: number; resonancePeriodCv: number;
  resonanceAmplitudeCv: number; leakThreshold: number; flowLimitThreshold: number;
}

export const DEFAULT_SETTINGS: AnalysisSettings = {
  sensitivity: 1, lookbackSec: 180, mergeSec: 120, minAwakeSec: 20,
  resonanceRateMin: 4.5, resonanceRateMax: 7.5, resonancePeriodCv: 0.1,
  resonanceAmplitudeCv: 0.18, leakThreshold: 24, flowLimitThreshold: 0.25,
};

export interface Breath {
  startSec: number; endSec: number; period: number; amplitude: number;
  duty: number; shape: number; rms: number; resonant: boolean;
}
export interface Evidence {
  type: "leak" | "flow-limit" | "central-wobble" | "apnea" | "pressure" | "plms" | "unseen";
  label: string; strength: number; secondsBefore: number; detail: string;
}
export interface AwakeningCandidate {
  id: string; timeSec: number; durationSec: number; confidence: number; score: number; evidence: Evidence[];
  topCause: Evidence["type"]; reason: string; terminalAwake?: boolean;
  featureShift: { rhythm: number; amplitude: number; duty: number; shape: number };
}
export interface ResonantSegment { startSec: number; endSec: number; rate: number; }
export interface SessionAnalysis {
  startTimeMs: number; durationSec: number; flow: SignalSeries; leak?: SignalSeries;
  flowLimit?: SignalSeries; pressure?: SignalSeries; breaths: Breath[];
  resonantSegments: ResonantSegment[]; candidates: AwakeningCandidate[]; annotations: EdfAnnotation[];
  finalAwakeningSec?: number;
}

const mean = (v: number[]) => v.length ? v.reduce((s, n) => s + n, 0) / v.length : 0;
const median = (v: number[]) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const std = (v: number[]) => {
  const m = mean(v); return v.length < 2 ? 0 : Math.sqrt(mean(v.map((n) => (n - m) ** 2)));
};
const cv = (v: number[]) => Math.abs(mean(v)) > 1e-6 ? std(v) / Math.abs(mean(v)) : 0;
const robustZ = (value: number, base: number[]) => {
  const center = median(base), mad = median(base.map((n) => Math.abs(n - center)));
  return Math.abs(value - center) / Math.max(mad * 1.4826, Math.abs(center) * 0.04, 0.01);
};

function smoothAndDetrend(values: Float32Array, rate: number): Float32Array {
  const out = new Float32Array(values.length), prefix = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) prefix[i + 1] = prefix[i] + values[i];
  const baseline = Math.max(1, Math.round(rate * 7.5)), smooth = Math.max(1, Math.round(rate * .08));
  for (let i = 0; i < values.length; i++) {
    const lo = Math.max(0, i - baseline), hi = Math.min(values.length, i + baseline + 1);
    const slo = Math.max(0, i - smooth), shi = Math.min(values.length, i + smooth + 1);
    out[i] = (prefix[shi] - prefix[slo]) / (shi - slo) - (prefix[hi] - prefix[lo]) / (hi - lo);
  }
  return out;
}

function extractBreaths(flow: SignalSeries): Breath[] {
  const rate = flow.sampleRate, values = smoothAndDetrend(flow.values, rate), sampled: number[] = [];
  for (let i = 0; i < values.length; i += Math.max(1, Math.floor(values.length / 5000))) sampled.push(Math.abs(values[i]));
  const hysteresis = Math.max(.15, median(sampled) * .12), starts: number[] = [];
  let armed = true;
  for (let i = 1; i < values.length; i++) {
    if (values[i] < -hysteresis) armed = true;
    if (armed && values[i - 1] <= hysteresis && values[i] > hysteresis) {
      if (!starts.length || (i - starts.at(-1)!) / rate >= 1.15) starts.push(i);
      armed = false;
    }
  }
  const breaths: Breath[] = [];
  for (let i = 0; i < starts.length - 1; i++) {
    const begin = starts[i], end = starts[i + 1], period = (end - begin) / rate;
    if (period < 1.2 || period > 15) continue;
    let peak = -Infinity, trough = Infinity, square = 0, inspEnd = end, area = 0;
    for (let j = begin; j < end; j++) {
      const n = values[j]; peak = Math.max(peak, n); trough = Math.min(trough, n); square += n * n;
      if (j > begin + rate * .25 && inspEnd === end && n <= 0) inspEnd = j;
      if (n > 0) area += n / rate;
    }
    const inspiration = Math.max(.1, (inspEnd - begin) / rate);
    breaths.push({ startSec: begin / rate, endSec: end / rate, period,
      amplitude: Math.max(.01, peak - trough), duty: inspiration / period,
      shape: peak > 0 ? area / (peak * inspiration) : 0,
      rms: Math.sqrt(square / (end - begin)), resonant: false });
  }
  return breaths;
}

function markResonance(breaths: Breath[], s: AnalysisSettings): ResonantSegment[] {
  const marked = new Array(breaths.length).fill(false);
  for (let i = 0; i < breaths.length; i++) {
    let end = i; while (end < breaths.length && breaths[end].endSec - breaths[i].startSec < 60) end++;
    const w = breaths.slice(i, end + 1); if (w.length < 5) continue;
    const rate = 60 / mean(w.map((b) => b.period));
    if (rate >= s.resonanceRateMin && rate <= s.resonanceRateMax
      && cv(w.map((b) => b.period)) <= s.resonancePeriodCv
      && cv(w.map((b) => b.amplitude)) <= s.resonanceAmplitudeCv
      && cv(w.map((b) => b.shape)) <= .16) for (let j = i; j <= end; j++) marked[j] = true;
  }
  breaths.forEach((b, i) => { b.resonant = marked[i]; });
  const segments: ResonantSegment[] = []; let start = -1;
  for (let i = 0; i <= breaths.length; i++) {
    if (i < breaths.length && marked[i] && start < 0) start = i;
    if ((i === breaths.length || !marked[i]) && start >= 0) {
      const part = breaths.slice(start, i);
      if (part.at(-1)!.endSec - part[0].startSec >= 45) segments.push({ startSec: part[0].startSec,
        endSec: part.at(-1)!.endSec, rate: 60 / mean(part.map((b) => b.period)) });
      start = -1;
    }
  }
  return segments;
}

function range(series: SignalSeries | undefined, startSec: number, endSec: number, sessionStart: number, sourceStart: number): number[] {
  if (!series) return [];
  const offset = (sourceStart - sessionStart) / 1000;
  const lo = Math.max(0, Math.floor((startSec - offset) * series.sampleRate));
  const hi = Math.min(series.values.length, Math.ceil((endSec - offset) * series.sampleRate));
  const values: number[] = [], stride = Math.max(1, Math.floor(series.sampleRate));
  for (let i = lo; i < hi; i += stride) values.push(series.values[i]);
  return values;
}

function correlation(values: number[], lag: number): number {
  if (values.length < lag * 2 + 2) return 0;
  const a = values.slice(0, -lag), b = values.slice(lag), am = mean(a), bm = mean(b);
  const numerator = a.reduce((sum, n, i) => sum + (n - am) * (b[i] - bm), 0);
  const denominator = Math.sqrt(a.reduce((s, n) => s + (n - am) ** 2, 0) * b.reduce((s, n) => s + (n - bm) ** 2, 0));
  return denominator ? numerator / denominator : 0;
}

function collectEvidence(time: number, breaths: Breath[], annotations: EdfAnnotation[], sessionStart: number,
  sources: Map<string, { series: SignalSeries; startTimeMs: number }>, settings: AnalysisSettings): Evidence[] {
  const from = Math.max(0, time - settings.lookbackSec), evidence: Evidence[] = [];
  const leakGraceSec = 12;
  const leak = sources.get("leak"), leakValues = leak
    ? range(leak.series, from, time + leakGraceSec, sessionStart, leak.startTimeMs).filter(Number.isFinite)
    : [];
  if (leakValues.length) {
    const baselineValues = leakValues.slice(0, Math.max(4, Math.floor(leakValues.length * .35)));
    const base = median(baselineValues), noise = median(baselineValues.map((value) => Math.abs(value - base))) * 1.4826;
    const peak = Math.max(...leakValues), delta = Math.max(0, peak - base);
    const adaptiveRise = Math.max(.5, noise * 3.5), microRise = Math.max(.2, noise * 2.25);
    const elevatedFloor = base + Math.max(.1, noise * 1.75);
    const elevatedCount = leakValues.filter((value) => value >= elevatedFloor).length;
    const elevatedFraction = elevatedCount / leakValues.length;
    const absoluteLargeLeak = peak >= settings.leakThreshold;
    const locallyExceptional = delta >= adaptiveRise;
    const microblip = delta >= microRise && elevatedCount >= 1;
    if (absoluteLargeLeak || locallyExceptional || microblip) {
      const peakIndex = leakValues.indexOf(peak);
      const peakSec = from + peakIndex / Math.max(1, leakValues.length - 1) * (time + leakGraceSec - from);
      const obviousTransition = delta >= 3.5;
      const strength = absoluteLargeLeak || obviousTransition
        ? Math.min(1, Math.max(peak / Math.max(settings.leakThreshold * 1.5, 1), delta / Math.max(adaptiveRise * 1.8, 1), elevatedFraction * 2.5))
        : Math.min(.62, .22 + delta / Math.max(adaptiveRise * 4, 1) + Math.min(.14, elevatedCount * .035));
      evidence.push({ type: "leak", label: absoluteLargeLeak ? "Large leak excursion" : obviousTransition ? "Abrupt leak transition" : "Leak microblip",
        strength,
        secondsBefore: Math.max(0, time - peakSec),
        detail: `${peak.toFixed(1)} L/min peak; +${delta.toFixed(1)} over ${base.toFixed(1)} local baseline${peakSec > time ? " at the transition" : ""}` });
    }
  }
  const flowLimitGraceSec = 12;
  const fl = sources.get("flowLimit"), flValues = fl
    ? range(fl.series, from, time + flowLimitGraceSec, sessionStart, fl.startTimeMs).filter(Number.isFinite)
    : [];
  if (flValues.length) {
    const baselineValues = flValues.slice(0, Math.max(4, Math.floor(flValues.length * .35)));
    const base = median(baselineValues), noise = median(baselineValues.map((value) => Math.abs(value - base))) * 1.4826;
    const peak = Math.max(...flValues), delta = Math.max(0, peak - base);
    const adaptiveRise = Math.max(.02, noise * 3.5), microRise = Math.max(.01, noise * 2.25);
    const elevatedFloor = base + Math.max(.005, noise * 1.75);
    const elevatedCount = flValues.filter((value) => value >= elevatedFloor).length;
    const elevatedFraction = elevatedCount / flValues.length;
    const absoluteFlowLimit = peak >= settings.flowLimitThreshold;
    const locallyExceptional = delta >= adaptiveRise;
    const microblip = delta >= microRise && elevatedCount >= 1;
    if (absoluteFlowLimit || locallyExceptional || microblip) {
      const peakIndex = flValues.indexOf(peak);
      const peakSec = from + peakIndex / Math.max(1, flValues.length - 1) * (time + flowLimitGraceSec - from);
      const strength = absoluteFlowLimit
        ? Math.min(1, Math.max(peak / Math.max(settings.flowLimitThreshold * 1.5, .01), elevatedFraction * 2.5))
        : Math.min(.62, .2 + delta / Math.max(adaptiveRise * 4, .08) + Math.min(.14, elevatedCount * .035));
      evidence.push({ type: "flow-limit", label: absoluteFlowLimit ? "Flow limitation" : "Flow-limit microblip",
        strength, secondsBefore: Math.max(0, time - peakSec),
        detail: `${peak.toFixed(2)} peak; +${delta.toFixed(2)} over ${base.toFixed(2)} local baseline${peakSec > time ? " at the transition" : ""}` });
    }
  }
  const local = breaths.filter((b) => b.startSec >= from && b.endSec <= time && !b.resonant), amplitudes = local.map((b) => b.amplitude);
  let wobble = 0; for (let lag = 3; lag <= Math.min(10, Math.floor(amplitudes.length / 2)); lag++) wobble = Math.max(wobble, correlation(amplitudes, lag));
  const ampCv = cv(amplitudes);
  if (amplitudes.length >= 12 && ampCv > .32 && wobble > .35) evidence.push({ type: "central-wobble", label: "Central wobble",
    strength: Math.min(1, ampCv * wobble * 2.4), secondsBefore: settings.lookbackSec / 2,
    detail: `Cyclic amplitude envelope (CV ${ampCv.toFixed(2)}, coherence ${wobble.toFixed(2)})` });
  const nearby = annotations.filter((e) => e.onsetSec >= from && e.onsetSec <= time && /apnea|hypopnea|arousal/i.test(e.text));
  const pause = local.reduce((longest, b) => Math.max(longest, b.period), 0), latest = nearby.at(-1);
  if (latest || pause >= 8) evidence.push({ type: "apnea", label: latest?.text ?? "Long flow pause",
    strength: Math.min(1, latest ? .75 + Math.min(latest.durationSec / 40, .25) : pause / 14),
    secondsBefore: latest ? Math.max(0, time - latest.onsetSec) : settings.lookbackSec / 2,
    detail: latest ? `${latest.durationSec ? `${latest.durationSec.toFixed(0)} s, ` : ""}flagged in EVE` : `${pause.toFixed(1)} s between inspirations` });
  const pressure = sources.get("therapyPressure") ?? sources.get("maskPressure");
  const pressureValues = pressure ? range(pressure.series, from, time, sessionStart, pressure.startTimeMs) : [];
  if (pressureValues.length > 2) {
    const movement = Math.max(...pressureValues) - Math.min(...pressureValues);
    if (movement >= 1.5) evidence.push({ type: "pressure", label: "Pressure movement", strength: Math.min(1, movement / 4),
      secondsBefore: settings.lookbackSec / 2, detail: `${movement.toFixed(1)} cmH₂O span in the lookback` });
  }
  if (!evidence.length) evidence.push({ type: "unseen", label: "No circuit-visible precursor", strength: .35, secondsBefore: 0,
    detail: "The trigger may be external, subtle, or outside the PAP circuit's sensing ability" });
  return evidence.sort((a, b) => b.strength - a.strength);
}

function remainsAwakeToSessionEnd(timeSec: number, breaths: Breath[]): boolean {
  const index = breaths.findIndex((breath) => breath.startSec >= timeSec);
  if (index < 12 || breaths.at(-1)!.endSec - timeSec < 90) return false;
  const baseline = breaths.slice(index - 12, index - 2).filter((breath) => !breath.resonant);
  if (baseline.length < 8) return false;
  const periods = baseline.map((breath) => breath.period), amplitudes = baseline.map((breath) => breath.amplitude), shapes = baseline.map((breath) => breath.shape);
  const beforeNoise = cv(periods) + cv(amplitudes) * .55 + cv(shapes) * .35;
  let stableRecoveryStart = -1;
  for (let cursor = index + 6; cursor <= breaths.length - 8; cursor += 3) {
    const recovery = breaths.slice(cursor, cursor + 8).filter((breath) => !breath.resonant);
    if (recovery.length < 6) { stableRecoveryStart = -1; continue; }
    const recoveryNoise = cv(recovery.map((breath) => breath.period)) + cv(recovery.map((breath) => breath.amplitude)) * .55
      + cv(recovery.map((breath) => breath.shape)) * .35;
    const recoveryShift = robustZ(median(recovery.map((breath) => breath.period)), periods)
      + robustZ(median(recovery.map((breath) => breath.amplitude)), amplitudes)
      + robustZ(median(recovery.map((breath) => breath.shape)), shapes);
    if (recoveryShift < 4.5 && recoveryNoise <= beforeNoise * 1.45 + .05) {
      if (stableRecoveryStart < 0) stableRecoveryStart = recovery[0].startSec;
      if (recovery.at(-1)!.endSec - stableRecoveryStart >= 60) return false;
    } else stableRecoveryStart = -1;
  }
  return true;
}

interface PlmsCadence { startSec: number; endSec: number; count: number; medianInterval: number; regularity: number; }

function detectPlmsCadences(candidates: { timeSec: number; durationSec: number }[]): PlmsCadence[] {
  const pings: number[] = [];
  for (const candidate of candidates) {
    if (candidate.durationSec > 150) continue;
    if (!pings.length || candidate.timeSec - pings.at(-1)! >= 10) pings.push(candidate.timeSec);
  }
  const cadences: PlmsCadence[] = [];
  for (let start = 0; start < pings.length;) {
    let end = start;
    while (end + 1 < pings.length) {
      const interval = pings[end + 1] - pings[end];
      if (interval < 10 || interval > 90) break;
      end++;
    }
    if (end - start + 1 >= 4) {
      const run = pings.slice(start, end + 1), intervals = run.slice(1).map((ping, index) => ping - run[index]);
      const medianInterval = median(intervals), intervalMad = median(intervals.map((interval) => Math.abs(interval - medianInterval)));
      const typicalFraction = intervals.filter((interval) => interval >= 15 && interval <= 45).length / intervals.length;
      if (medianInterval >= 15 && medianInterval <= 45 && typicalFraction >= .6 && intervalMad <= 18) cadences.push({
        startSec: run[0], endSec: run.at(-1)!, count: run.length, medianInterval,
        regularity: Math.max(0, 1 - intervalMad / Math.max(1, medianInterval)),
      });
    }
    start = Math.max(start + 1, end + 1);
  }
  return cadences;
}

export function analyzeParsedSession(parsed: ParsedEdf[], settings: AnalysisSettings = DEFAULT_SETTINGS): SessionAnalysis {
  const sources = new Map<string, { series: SignalSeries; startTimeMs: number }>(), annotations: EdfAnnotation[] = [];
  const flowFile = parsed.find((file) => file.series.some((series) => series.channel === "flow"));
  if (!flowFile) throw new Error("This session has no high-resolution ResMed flow channel.");
  const sessionStart = flowFile.header.startTimeMs;
  for (const file of parsed) {
    for (const series of file.series) if (!sources.has(series.channel)) sources.set(series.channel, { series, startTimeMs: file.header.startTimeMs });
    for (const event of file.annotations) annotations.push({ ...event, onsetSec: event.onsetSec + (file.header.startTimeMs - sessionStart) / 1000 });
  }
  const flowSource = sources.get("flow")!, flow = flowSource.series, breaths = extractBreaths(flow);
  const resonantSegments = markResonance(breaths, settings), raw: Omit<AwakeningCandidate, "evidence" | "topCause">[] = [];
  for (let i = 14; i < breaths.length - 6; i++) {
    const baseline = breaths.slice(i - 12, i - 2).filter((b) => !b.resonant), after = breaths.slice(i, i + 6);
    if (baseline.length < 8 || after.length < 5 || after.filter((b) => b.resonant).length / after.length > .25) continue;
    const periods = baseline.map((b) => b.period), amplitudes = baseline.map((b) => b.amplitude);
    const duties = baseline.map((b) => b.duty), shapes = baseline.map((b) => b.shape);
    const shifts = { rhythm: robustZ(median(after.map((b) => b.period)), periods),
      amplitude: robustZ(median(after.map((b) => b.amplitude)), amplitudes), duty: robustZ(median(after.map((b) => b.duty)), duties),
      shape: robustZ(median(after.map((b) => b.shape)), shapes) };
    const beforeNoise = cv(periods) + cv(amplitudes) * .55 + cv(shapes) * .35;
    const afterNoise = cv(after.map((b) => b.period)) + cv(after.map((b) => b.amplitude)) * .55 + cv(after.map((b) => b.shape)) * .35;
    const direction = afterNoise - beforeNoise, sustain = after.at(-1)!.endSec - after[0].startSec;
    const score = shifts.rhythm * .25 + shifts.amplitude * .25 + shifts.duty * .15 + shifts.shape * .2 + Math.max(0, direction) * 3.2;
    const threshold = 3.6 / Math.max(.55, settings.sensitivity);
    if (score >= threshold && direction > .04 && sustain >= Math.min(settings.minAwakeSec, 14)) {
      const strongest = Object.entries(shifts).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([key]) => key).join(" + ");
      let episodeEnd = after.at(-1)!.endSec;
      for (let cursor = i + 6; cursor < Math.min(breaths.length - 5, i + 150); cursor++) {
        const recovery = breaths.slice(cursor, cursor + 5);
        const recoveryNoise = cv(recovery.map((b) => b.period)) + cv(recovery.map((b) => b.amplitude)) * .55 + cv(recovery.map((b) => b.shape)) * .35;
        const recoveryShift = robustZ(median(recovery.map((b) => b.period)), periods)
          + robustZ(median(recovery.map((b) => b.amplitude)), amplitudes)
          + robustZ(median(recovery.map((b) => b.shape)), shapes);
        episodeEnd = recovery.at(-1)!.endSec;
        if (recoveryShift < 4.5 && recoveryNoise <= beforeNoise * 1.45 + .05) break;
      }
      raw.push({ id: `wake-${Math.round(breaths[i].startSec)}`, timeSec: breaths[i].startSec,
        durationSec: Math.max(settings.minAwakeSec, Math.min(600, episodeEnd - breaths[i].startSec)),
        confidence: Math.min(.99, .45 + (score - threshold) / 8), score,
        reason: `Sustained ${strongest} shift with rising breath-to-breath irregularity`, featureShift: shifts });
    }
  }
  const plmsCadences = detectPlmsCadences(raw), merged: typeof raw = [];
  for (const candidate of raw) {
    const previous = merged.at(-1);
    if (previous && candidate.timeSec - previous.timeSec < settings.mergeSec) {
      const end = Math.max(previous.timeSec + previous.durationSec, candidate.timeSec + candidate.durationSec);
      if (candidate.score > previous.score) merged[merged.length - 1] = { ...candidate, durationSec: end - candidate.timeSec };
      else previous.durationSec = end - previous.timeSec;
    } else merged.push(candidate);
  }
  const candidates = merged.map((candidate) => {
    const terminalAwake = remainsAwakeToSessionEnd(candidate.timeSec, breaths);
    let evidence = collectEvidence(candidate.timeSec, breaths, annotations, sessionStart, sources, settings);
    const cadence = !terminalAwake && evidence.length === 1 && evidence[0].type === "unseen"
      ? plmsCadences.find((series) => series.startSec <= candidate.timeSec + candidate.durationSec + 15 && series.endSec >= candidate.timeSec - 15)
      : undefined;
    if (cadence) evidence = [{ type: "plms", label: "Possible PLMS timing",
      strength: Math.min(.68, .46 + Math.min(.12, (cadence.count - 4) * .025) + cadence.regularity * .1), secondsBefore: 0,
      detail: `${cadence.count} short morphology pings, median ${cadence.medianInterval.toFixed(0)} s apart; PLMS-compatible cadence, but PAP cannot sense limb movement` }, ...evidence]
      .sort((a, b) => b.strength - a.strength);
    return { ...candidate, evidence, topCause: evidence[0].type, terminalAwake };
  });
  const finalAwakeningSec = candidates.find((candidate) => candidate.terminalAwake)?.timeSec;
  return { startTimeMs: sessionStart, durationSec: flow.values.length / flow.sampleRate, flow,
    leak: sources.get("leak")?.series, flowLimit: sources.get("flowLimit")?.series,
    pressure: (sources.get("therapyPressure") ?? sources.get("maskPressure"))?.series,
    breaths, resonantSegments, candidates, annotations, finalAwakeningSec };
}

export function makeDemoSession(): SessionAnalysis {
  const sampleRate = 25, durationSec = 50 * 60, values = new Float32Array(durationSec * sampleRate); let seed = 21987;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff - .5; };
  for (let i = 0; i < values.length; i++) {
    const t = i / sampleRate; let rate = t < 9 * 60 ? .1 : .21, amplitude = t < 9 * 60 ? 18 : 28, noise = .7;
    if (t > 25 * 60 && t < 27.5 * 60) amplitude *= .55 + .45 * Math.sin((t - 25 * 60) / 17) ** 2;
    if (t > 27.5 * 60 && t < 29 * 60) { rate = .27 + random() * .09; amplitude = 35 + random() * 18; noise = 5; }
    if (t > 41.5 * 60 && t < 43 * 60) { rate = .3 + random() * .08; amplitude = 38 + random() * 22; noise = 6; }
    values[i] = amplitude * Math.sin(Math.PI * 2 * rate * t) + random() * noise;
  }
  const slowRate = .5, slowLength = durationSec * slowRate, leak = new Float32Array(slowLength);
  const flowLimit = new Float32Array(slowLength), pressure = new Float32Array(slowLength);
  for (let i = 0; i < slowLength; i++) {
    const t = i / slowRate; leak[i] = t > 40.5 * 60 && t < 42.1 * 60 ? 34 + Math.sin(t / 8) * 5 : 3 + Math.max(0, random() * 2);
    flowLimit[i] = t > 24 * 60 && t < 26.5 * 60 ? .34 + random() * .08 : Math.max(0, random() * .06);
    pressure[i] = 8 + (t > 24 * 60 ? Math.min(2.2, (t - 24 * 60) / 65) : 0);
  }
  const startTimeMs = new Date(2026, 7, 6, 23, 12).getTime();
  const header = { fileName: "DEMO.edf", patient: "demo", recording: "synthetic", startTimeMs, headerBytes: 0,
    numRecords: durationSec, recordDuration: 1, durationSec, signals: [] };
  return analyzeParsedSession([{ header, series: [{ channel: "flow", label: "Flow.40ms", unit: "L/min", sampleRate, values }],
    annotations: [{ onsetSec: 26.8 * 60, durationSec: 12, text: "Central apnea" }] },
  { header, series: [{ channel: "leak", label: "Leak.2s", unit: "L/min", sampleRate: slowRate, values: leak },
    { channel: "flowLimit", label: "FlowLim.2s", unit: "", sampleRate: slowRate, values: flowLimit },
    { channel: "therapyPressure", label: "Press.2s", unit: "cmH2O", sampleRate: slowRate, values: pressure }], annotations: [] }]);
}

export function formatClock(seconds: number): string {
  const n = Math.max(0, Math.round(seconds)), h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
