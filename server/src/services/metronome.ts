// GLOBAL metronome read/write (GET/PUT /metronome), shared by the Fastify app and the runtime router.
//
// The metronome lives on the two virtual GLOBAL blocks:
//   block 1 (GLOBAL):      the enable enum + the three output-level knobs
//   block 2 (CONTROLLERS): the tempo knob + the tempo-to-use enum
// The rows are read through the CLASSIC block-params route (the generic one cannot resolve a non-positional
// GLOBAL body); writes go through the driver's ordinary setParam, so GLOBAL's persistent-write guard applies.
//
// Param ids are derived from the model's bundled catalog (they differ per model: FM3 14878 / FM9 14907 /
// III 14655; FM9 levels 133..135 vs 119..121) — the codec's metronome-catalog guard keeps those rows alive.
//
// A PUT is validated IN FULL before the first write: a batch that names an unknown pid or an out-of-range
// value answers 400 with zero writes (the widget sends one field at a time, an API client may batch).
import { PROFILES, paramLabel } from '../devices.js';
import type { BlockParamsDTO, BlockParamsV2DTO, DeviceDriver } from '../drivers/types.js';

export const METRONOME_GLOBAL_EID = 1;
export const METRONOME_CONTROLLERS_EID = 2;

/** The rows the metronome is composed of, on one device model. */
export interface MetronomePids {
  toggle: number;
  levels: { paramId: number; label: string }[];
  tempo: number;
  tempoToUse: number;
}

export interface MetronomeLevelValue {
  paramId: number;
  label: string;
  value: number;
  /** The served display range (dB); the Axis inputs clamp to it. */
  min: number;
  max: number;
}

export interface MetronomeValues {
  enabled: boolean;
  levels: MetronomeLevelValue[];
  tempo: number;
  /** The served BPM range; the Axis input clamps to it. */
  tempoMin: number;
  tempoMax: number;
  tempoToUse: number;
}

/** GET /metronome body: the state under `values`, null when the read could not be resolved. */
export interface MetronomeState {
  supported: true;
  values: MetronomeValues | null;
}

/** PUT /metronome body: any subset. Level values are the display dB, tempo is BPM, tempoToUse an ordinal. */
export interface MetronomePatch {
  enabled?: boolean;
  levels?: { paramId: number; value: number }[];
  tempo?: number;
  tempoToUse?: number;
}

const LEVEL_NAMES = ['GLOBAL_METLEVEL1', 'GLOBAL_METLEVEL2', 'GLOBAL_METLEVEL3'] as const;

/** The metronome's param ids on `modelId`, or null when the model has no GLOBAL metronome (AM4/VP4/gen-2/gen-1). */
export function metronomePidsForModel(modelId: number): MetronomePids | null {
  const prof = PROFILES[modelId];
  if (!prof) return null;
  const global = prof.params.GLOBAL ?? [];
  const controllers = prof.params.CONTROLLERS ?? [];
  const pid = (rows: typeof global, name: string): number | undefined => rows.find((r) => r.name === name)?.paramId;
  const toggle = pid(global, 'GLOBAL_METRONOME');
  const tempo = pid(controllers, 'CONTROLLERS_TEMPO');
  const tempoToUse = pid(controllers, 'CONTROLLERS_TEMPOTOUSE');
  const levels = LEVEL_NAMES.map((name) => {
    const row = global.find((r) => r.name === name);
    return row ? { paramId: row.paramId, label: paramLabel(row) } : null;
  });
  if (toggle == null || tempo == null || tempoToUse == null || levels.some((l) => l === null)) return null;
  return { toggle, levels: levels as { paramId: number; label: string }[], tempo, tempoToUse };
}

type AnyBlockParams = BlockParamsDTO | BlockParamsV2DTO;

/** The classic response's row for `pid` (float rows in `named`, selectors in `enums`). */
function rowValue(dto: AnyBlockParams, pid: number): number | null {
  const named = dto.named.find((p) => p.id === pid);
  if (named) return named.unresolved ? null : named.value;
  const en = dto.enums.find((p) => p.id === pid);
  if (en) return en.unresolved ? null : en.value;
  return null;
}

/** The served display range of a linear row, or null when the row is missing/non-linear. */
function displayRange(modelId: number, family: 'GLOBAL' | 'CONTROLLERS', pid: number): { min: number; max: number } | null {
  const range = PROFILES[modelId]?.ranges[family]?.[pid];
  if (!range || range.kind !== 'float' || range.taper === 'log') return null;
  if (!(range.displayMax > range.displayMin)) return null;
  return { min: range.displayMin, max: range.displayMax };
}

/** Read the composed state; null when a row is missing/unresolved (never throws for that). */
export async function readMetronome(d: DeviceDriver): Promise<MetronomeValues | null> {
  const pids = metronomePidsForModel(d.modelId);
  if (!pids || !d.blockParams) return null;
  const [global, controllers] = await Promise.all([
    d.blockParams(METRONOME_GLOBAL_EID, { observe: false }),
    d.blockParams(METRONOME_CONTROLLERS_EID, { observe: false })
  ]);
  const enabled = rowValue(global, pids.toggle);
  const tempo = rowValue(controllers, pids.tempo);
  const tempoToUse = rowValue(controllers, pids.tempoToUse);
  if (enabled == null || tempo == null || tempoToUse == null) return null;
  const levels: MetronomeLevelValue[] = [];
  for (const level of pids.levels) {
    const value = rowValue(global, level.paramId);
    if (value == null) return null;
    const range = displayRange(d.modelId, 'GLOBAL', level.paramId);
    levels.push({ ...level, value, min: range?.min ?? value, max: range?.max ?? value });
  }
  const tempoRange = displayRange(d.modelId, 'CONTROLLERS', pids.tempo);
  return {
    enabled: enabled !== 0,
    levels,
    tempo,
    tempoMin: tempoRange?.min ?? tempo,
    tempoMax: tempoRange?.max ?? tempo,
    tempoToUse
  };
}

export interface MetronomeWriteResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/** A parsed PUT body, or the 400 reason. The handler uses this so a malformed shape never throws (500). */
export type MetronomePatchParse = { ok: true; patch: MetronomePatch } | { ok: false; error: string };

/** Shape/type guard for the PUT body: booleans stay booleans, levels must be an array of {paramId,value}. */
export function parseMetronomePatch(body: unknown): MetronomePatchParse {
  if (body == null) return { ok: true, patch: {} };
  if (typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'invalid-body' };
  const raw = body as Record<string, unknown>;
  const patch: MetronomePatch = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'invalid-enabled' };
    patch.enabled = raw.enabled;
  }
  if (raw.levels !== undefined) {
    if (!Array.isArray(raw.levels)) return { ok: false, error: 'invalid-levels' };
    const levels: { paramId: number; value: number }[] = [];
    for (const item of raw.levels) {
      if (!item || typeof item !== 'object') return { ok: false, error: 'invalid-levels' };
      const { paramId, value } = item as Record<string, unknown>;
      if (typeof paramId !== 'number' || !Number.isFinite(paramId)) return { ok: false, error: 'invalid-levels' };
      if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, error: 'invalid-levels' };
      levels.push({ paramId, value });
    }
    patch.levels = levels;
  }
  if (raw.tempo !== undefined) {
    if (typeof raw.tempo !== 'number' || !Number.isFinite(raw.tempo)) return { ok: false, error: 'invalid-tempo' };
    patch.tempo = raw.tempo;
  }
  if (raw.tempoToUse !== undefined) {
    if (raw.tempoToUse === true) patch.tempoToUse = 1;
    else if (raw.tempoToUse === false) patch.tempoToUse = 0;
    else if (raw.tempoToUse === 0 || raw.tempoToUse === 1) patch.tempoToUse = raw.tempoToUse;
    else return { ok: false, error: 'invalid-tempoToUse' };
  }
  return { ok: true, patch };
}

interface PlannedWrite { eid: number; pid: number; value: number; continuous: boolean }

/**
 * Apply a partial patch: validation of EVERY field first (types, ids, finite in-range values, linear rows),
 * then the writes sequentially in this order — toggle (1/toggle), each level (1/119..121), tempo (2/32),
 * tempoToUse (2/33). A validation failure returns 400 with zero writes.
 */
export async function writeMetronome(d: DeviceDriver, patch: MetronomePatch): Promise<MetronomeWriteResult> {
  const pids = metronomePidsForModel(d.modelId);
  if (!pids || !d.setParam) return { ok: false, status: 501, error: 'unsupported' };
  const writes: PlannedWrite[] = [];
  const norm = (family: 'GLOBAL' | 'CONTROLLERS', pid: number, display: number): number | null => {
    const range = displayRange(d.modelId, family, pid);
    if (!range || display < range.min || display > range.max) return null;
    return Math.max(0, Math.min(1, (display - range.min) / (range.max - range.min)));
  };
  // ── validate everything, write nothing yet ──
  if (patch.enabled !== undefined) writes.push({ eid: METRONOME_GLOBAL_EID, pid: pids.toggle, value: patch.enabled ? 1 : 0, continuous: false });
  for (const level of patch.levels ?? []) {
    if (!pids.levels.some((l) => l.paramId === level.paramId)) return { ok: false, status: 400, error: `unknown-level:${level.paramId}` };
    const value = norm('GLOBAL', level.paramId, level.value);
    if (value == null) return { ok: false, status: 400, error: `bad-value:${level.paramId}` };
    writes.push({ eid: METRONOME_GLOBAL_EID, pid: level.paramId, value, continuous: true });
  }
  if (patch.tempo !== undefined) {
    const value = norm('CONTROLLERS', pids.tempo, patch.tempo);
    if (value == null) return { ok: false, status: 400, error: 'bad-value:tempo' };
    writes.push({ eid: METRONOME_CONTROLLERS_EID, pid: pids.tempo, value, continuous: true });
  }
  if (patch.tempoToUse !== undefined) {
    if (patch.tempoToUse !== 0 && patch.tempoToUse !== 1) return { ok: false, status: 400, error: 'bad-value:tempoToUse' };
    writes.push({ eid: METRONOME_CONTROLLERS_EID, pid: pids.tempoToUse, value: patch.tempoToUse, continuous: false });
  }
  // ── all valid: now write sequentially (a GLOBAL refusal still throws from the driver's guard) ──
  for (const write of writes) await d.setParam(write.eid, write.pid, write.value, write.continuous);
  return { ok: true };
}
