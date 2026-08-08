export type CanonicalChannel =
  | "flow"
  | "maskPressureHi"
  | "maskPressure"
  | "therapyPressure"
  | "epap"
  | "leak"
  | "flowLimit"
  | "respRate"
  | "tidalVolume"
  | "minuteVent"
  | "snore"
  | "annotations"
  | "unknown";

export interface EdfSignalHeader {
  index: number;
  label: string;
  transducer: string;
  dimension: string;
  physicalMin: number;
  physicalMax: number;
  digitalMin: number;
  digitalMax: number;
  prefilter: string;
  samplesPerRecord: number;
  canonical: CanonicalChannel;
}

export interface EdfHeader {
  fileName: string;
  patient: string;
  recording: string;
  startTimeMs: number;
  headerBytes: number;
  numRecords: number;
  recordDuration: number;
  durationSec: number;
  signals: EdfSignalHeader[];
}

export interface SignalSeries {
  channel: CanonicalChannel;
  label: string;
  unit: string;
  sampleRate: number;
  values: Float32Array;
}

export interface EdfAnnotation {
  onsetSec: number;
  durationSec: number;
  text: string;
}

export interface ParsedEdf {
  header: EdfHeader;
  series: SignalSeries[];
  annotations: EdfAnnotation[];
}

export interface ScannedFile {
  file: File;
  header: EdfHeader;
  kind: "BRP" | "PLD" | "EVE" | "CSL" | "SAD" | "OTHER";
  groupKey: string;
}

export interface SessionFiles {
  id: string;
  startTimeMs: number;
  durationSec: number;
  files: ScannedFile[];
  discarded: boolean;
  discardReason?: string;
}

const decoder = new TextDecoder("latin1");

function ascii(buffer: ArrayBuffer, start: number, length: number): string {
  return decoder.decode(new Uint8Array(buffer, start, Math.max(0, Math.min(length, buffer.byteLength - start)))).trim();
}

function numberField(buffer: ArrayBuffer, start: number, length: number, fallback = 0): number {
  const parsed = Number.parseFloat(ascii(buffer, start, length));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function canonicalize(label: string): CanonicalChannel {
  const value = label.trim().toLocaleLowerCase();
  if (value.startsWith("edf annotations")) return "annotations";
  if (value.startsWith("flow") && !value.startsWith("flowlim")) return "flow";
  if (value.startsWith("press.40ms") || value.startsWith("mask pres") && value.includes("40")) return "maskPressureHi";
  if (value.startsWith("mask pres") || value.startsWith("maskpress.2s")) return "maskPressure";
  if (value.startsWith("therapy pres") || value.startsWith("press.2s")) return "therapyPressure";
  if (["exp pres", "eprpress.2s", "epap", "s.bl.epap"].some((prefix) => value.startsWith(prefix))) return "epap";
  if (["leak", "leck", "fuites", "fuite", "fuga", "lekk", "lack", "läck", "leak.2s", "sızıntı"].some((prefix) => value.startsWith(prefix))) return "leak";
  if (value.startsWith("ffl index") || value.startsWith("flowlim.2s")) return "flowLimit";
  if (["rr", "af", "fr", "resprate.2s"].some((prefix) => value.startsWith(prefix))) return "respRate";
  if (["vt", "vc", "tidvol.2s"].some((prefix) => value.startsWith(prefix))) return "tidalVolume";
  if (["mv", "vm", "minvent.2s"].some((prefix) => value.startsWith(prefix))) return "minuteVent";
  if (value.startsWith("snore")) return "snore";
  return "unknown";
}

function parseStart(dateText: string, timeText: string): number {
  const [day, month, shortYear] = dateText.split(".").map(Number);
  const [hour, minute, second] = timeText.split(".").map(Number);
  if (![day, month, shortYear, hour, minute, second].every(Number.isFinite)) return Number.NaN;
  const year = shortYear >= 85 ? 1900 + shortYear : 2000 + shortYear;
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

export function parseEdfHeader(buffer: ArrayBuffer, fileName: string, fileSize?: number): EdfHeader {
  if (buffer.byteLength < 256) throw new Error(`${fileName}: shorter than the EDF fixed header`);
  const headerBytes = numberField(buffer, 184, 8, 256);
  const signalCount = numberField(buffer, 252, 4, 0);
  if (!Number.isInteger(signalCount) || signalCount < 1 || signalCount > 256) {
    throw new Error(`${fileName}: implausible EDF signal count (${signalCount})`);
  }
  if (headerBytes < 256 + signalCount * 256 || buffer.byteLength < 256 + signalCount * 256) {
    throw new Error(`${fileName}: incomplete EDF signal header`);
  }

  let cursor = 256;
  const readBlock = (width: number): string[] => {
    const values = Array.from({ length: signalCount }, (_, index) => ascii(buffer, cursor + index * width, width));
    cursor += signalCount * width;
    return values;
  };
  const labels = readBlock(16);
  const transducers = readBlock(80);
  const dimensions = readBlock(8);
  const physicalMins = readBlock(8).map(Number);
  const physicalMaxes = readBlock(8).map(Number);
  const digitalMins = readBlock(8).map(Number);
  const digitalMaxes = readBlock(8).map(Number);
  const prefilters = readBlock(80);
  const samples = readBlock(8).map(Number);
  readBlock(32);

  const signals = labels.map((label, index) => ({
    index,
    label,
    transducer: transducers[index],
    dimension: dimensions[index],
    physicalMin: physicalMins[index],
    physicalMax: physicalMaxes[index],
    digitalMin: digitalMins[index],
    digitalMax: digitalMaxes[index],
    prefilter: prefilters[index],
    samplesPerRecord: samples[index],
    canonical: canonicalize(label),
  }));

  const recordDuration = numberField(buffer, 244, 8, 1);
  let numRecords = numberField(buffer, 236, 8, -1);
  if (numRecords < 0 && fileSize) {
    const bytesPerRecord = signals.reduce((sum, signal) => sum + signal.samplesPerRecord * 2, 0);
    numRecords = bytesPerRecord ? Math.floor((fileSize - headerBytes) / bytesPerRecord) : 0;
  }
  return {
    fileName,
    patient: ascii(buffer, 8, 80),
    recording: ascii(buffer, 88, 80),
    startTimeMs: parseStart(ascii(buffer, 168, 8), ascii(buffer, 176, 8)),
    headerBytes,
    numRecords,
    recordDuration,
    durationSec: Math.max(0, numRecords * recordDuration),
    signals,
  };
}

function fileKind(name: string, signals: EdfSignalHeader[]): ScannedFile["kind"] {
  const suffix = name.match(/_(BRP|PLD|EVE|CSL|SAD|SA2|AEV)\.edf$/i)?.[1]?.toUpperCase();
  if (suffix === "BRP" || suffix === "PLD" || suffix === "EVE" || suffix === "CSL" || suffix === "SAD") return suffix;
  if (signals.some((signal) => signal.canonical === "flow")) return "BRP";
  if (signals.some((signal) => ["leak", "flowLimit", "therapyPressure"].includes(signal.canonical))) return "PLD";
  if (signals.some((signal) => signal.canonical === "annotations")) return "EVE";
  return "OTHER";
}

function groupingKey(name: string, startTimeMs: number): string {
  const normalized = name.replace(/\\/g, "/").split("/").at(-1) ?? name;
  const prefix = normalized.match(/^(.*)_(?:BRP|PLD|EVE|CSL|SAD|SA2|AEV)\.edf$/i)?.[1];
  return prefix || (Number.isFinite(startTimeMs) ? `time-${Math.round(startTimeMs / 60000)}` : normalized);
}

export async function scanEdfFiles(files: File[], onProgress?: (done: number, total: number) => void): Promise<SessionFiles[]> {
  const edfFiles = files.filter((file) => file.name.toLocaleLowerCase().endsWith(".edf"));
  const scanned: ScannedFile[] = [];
  for (let index = 0; index < edfFiles.length; index += 1) {
    const file = edfFiles[index];
    try {
      const fixed = await file.slice(0, Math.min(file.size, 256)).arrayBuffer();
      const signalCount = numberField(fixed, 252, 4, 0);
      const needed = 256 + Math.max(0, signalCount) * 256;
      const headerBuffer = await file.slice(0, Math.min(file.size, needed)).arrayBuffer();
      const header = parseEdfHeader(headerBuffer, file.name, file.size);
      scanned.push({ file, header, kind: fileKind(file.name, header.signals), groupKey: groupingKey(file.name, header.startTimeMs) });
    } catch {
      // Non-EDF and malformed files are intentionally ignored during a folder scan.
    }
    onProgress?.(index + 1, edfFiles.length);
  }

  const groups = new Map<string, ScannedFile[]>();
  for (const item of scanned) groups.set(item.groupKey, [...(groups.get(item.groupKey) ?? []), item]);
  return [...groups.entries()].map(([id, groupFiles]) => {
    const brp = groupFiles.find((item) => item.kind === "BRP");
    const durationSec = brp?.header.durationSec ?? Math.max(...groupFiles.map((item) => item.header.durationSec), 0);
    const startTimeMs = brp?.header.startTimeMs ?? Math.min(...groupFiles.map((item) => item.header.startTimeMs));
    const hasFlow = Boolean(brp?.header.signals.some((signal) => signal.canonical === "flow"));
    return {
      id,
      startTimeMs,
      durationSec,
      files: groupFiles,
      discarded: durationSec < 1800 || !hasFlow,
      discardReason: durationSec < 1800 ? "Under 30 minutes" : !hasFlow ? "No high-resolution flow channel" : undefined,
    };
  }).sort((a, b) => a.startTimeMs - b.startTimeMs);
}

function normalizeUnit(channel: CanonicalChannel, unit: string, values: Float32Array): { unit: string; values: Float32Array } {
  const compact = unit.toLocaleLowerCase().replace(/\s/g, "");
  if ((channel === "flow" || channel === "leak") && (compact === "l/s" || compact === "l/sec" || compact === "lps")) {
    for (let index = 0; index < values.length; index += 1) values[index] *= 60;
    return { unit: "L/min", values };
  }
  return { unit, values };
}

function parseTal(bytes: Uint8Array): EdfAnnotation[] {
  const text = decoder.decode(bytes);
  const annotations: EdfAnnotation[] = [];
  for (const tal of text.split("\0")) {
    if (!tal) continue;
    const firstMark = tal.search(/[\u0014\u0015]/);
    if (firstMark < 0) continue;
    const onsetSec = Number.parseFloat(tal.slice(0, firstMark));
    let rest = tal.slice(firstMark);
    let durationSec = 0;
    if (rest[0] === "\u0015") {
      const end = rest.indexOf("\u0014");
      durationSec = Number.parseFloat(rest.slice(1, end)) || 0;
      rest = rest.slice(end);
    }
    for (const label of rest.split("\u0014").map((value) => value.trim()).filter(Boolean)) {
      if (Number.isFinite(onsetSec)) annotations.push({ onsetSec, durationSec, text: label });
    }
  }
  return annotations;
}

export function parseEdf(buffer: ArrayBuffer, header: EdfHeader, wanted?: CanonicalChannel[]): ParsedEdf {
  const view = new DataView(buffer);
  const records = Math.max(0, header.numRecords);
  const wantedSet = new Set(wanted ?? header.signals.map((signal) => signal.canonical));
  const outputs = new Map<number, Float32Array>();
  const annotationChunks: Uint8Array[] = [];
  for (const signal of header.signals) {
    if (wantedSet.has(signal.canonical) && signal.canonical !== "unknown" && signal.canonical !== "annotations") {
      outputs.set(signal.index, new Float32Array(records * signal.samplesPerRecord));
    }
  }

  let offset = header.headerBytes;
  for (let record = 0; record < records; record += 1) {
    for (const signal of header.signals) {
      const byteLength = signal.samplesPerRecord * 2;
      if (offset + byteLength > buffer.byteLength) break;
      if (signal.canonical === "annotations") {
        annotationChunks.push(new Uint8Array(buffer.slice(offset, offset + byteLength)));
      } else {
        const target = outputs.get(signal.index);
        if (target) {
          const digitalRange = signal.digitalMax - signal.digitalMin;
          const gain = digitalRange ? (signal.physicalMax - signal.physicalMin) / digitalRange : 1;
          const physicalOffset = signal.physicalMin - signal.digitalMin * gain;
          const targetOffset = record * signal.samplesPerRecord;
          for (let sample = 0; sample < signal.samplesPerRecord; sample += 1) {
            target[targetOffset + sample] = view.getInt16(offset + sample * 2, true) * gain + physicalOffset;
          }
        }
      }
      offset += byteLength;
    }
  }

  const series = header.signals.flatMap((signal) => {
    const values = outputs.get(signal.index);
    if (!values) return [];
    const normalized = normalizeUnit(signal.canonical, signal.dimension, values);
    return [{
      channel: signal.canonical,
      label: signal.label,
      unit: normalized.unit,
      sampleRate: signal.samplesPerRecord / header.recordDuration,
      values: normalized.values,
    } satisfies SignalSeries];
  });
  const annotationBytes = new Uint8Array(annotationChunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let annotationOffset = 0;
  for (const chunk of annotationChunks) {
    annotationBytes.set(chunk, annotationOffset);
    annotationOffset += chunk.length;
  }
  return { header, series, annotations: parseTal(annotationBytes) };
}

export async function parseSessionFiles(session: SessionFiles): Promise<ParsedEdf[]> {
  const parsed: ParsedEdf[] = [];
  for (const item of session.files) {
    const wanted: CanonicalChannel[] = item.kind === "BRP"
      ? ["flow", "maskPressureHi", "annotations"]
      : item.kind === "PLD"
        ? ["leak", "flowLimit", "therapyPressure", "maskPressure", "epap", "respRate", "annotations"]
        : ["annotations"];
    const buffer = await item.file.arrayBuffer();
    parsed.push(parseEdf(buffer, item.header, wanted));
  }
  return parsed;
}
