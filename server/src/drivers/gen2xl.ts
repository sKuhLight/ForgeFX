// Experimental Axe-Fx II XL reader. The XL+ descriptor is not model-aware, so only
// the independently addressable grid and name queries are exposed until verified.
import {
  AXE_FX_II_BLOCKS,
  BLOCK_BY_ID,
  IDS_BY_GROUP,
  KNOWN_PARAMS,
  MODEL_IDS,
  buildGetAllParams,
  buildGetBlockParameterValue,
  buildGetGridLayout,
  buildGetModifierValue,
  buildGetPresetName,
  buildGetPresetNumber,
  buildGetStoredPresetName,
  buildQueryStates,
  buildSetBlockBypass,
  buildSetBlockParameterValueInteger,
  buildSetCellRouting,
  buildSetGridCell,
  buildStorePreset,
  buildSwitchPreset,
  isGetAllParamsResponseComplete,
  isGetBlockParameterResponse,
  isGetGridLayoutResponse,
  isGetPresetNameResponse,
  isGetPresetNumberResponse,
  isQueryStatesResponse,
  mapQueryStatesToBlocks,
  parseGetAllParamsResponse,
  parseAxeFxIIStatusResponse,
  parseGetBlockParameterResponseChecked,
  parseGetGridLayoutResponse,
  parseGetModifierValueResponse,
  parseGetPresetNameResponse,
  parseGetPresetNumberResponse,
  parseGetStoredPresetNameResponse,
  parseQueryStatesResponse,
  type AxeFxIIParam,
  type GridCell,
} from 'forgefx-midi/gen2/axe-fx-ii';
import { AXEFX2_DESCRIPTOR } from 'forgefx-midi/devices/gen2';
import { isMutingBypassMode } from 'forgefx-midi/devices/gen3';
import { resolveParamKind } from 'forgefx-midi/core';
import { isTransportTimeout } from '../transport/types.js';
import type { BlockParamsDTO, DeviceDriver, DriverCapabilities, DriverCtx, EnumParam, NamedParam, PresetBlockDTO, PresetGridDTO } from './types.js';

const MODEL_ID = MODEL_IDS['axe-fx-ii-xl'];
const PRESET_COUNT = 768;
const placeableBlocks = AXE_FX_II_BLOCKS.filter((block) =>
  !['INPUT', 'OUTPUT', 'CONTROLLERS'].includes(block.groupCode));
const placeableIds = new Set(placeableBlocks.map((block) => block.id));

export function createGen2XlDriver(ctx: DriverCtx): DeviceDriver {
  let pendingScan: Promise<{ count: number; presets: { location: number; code: string; name: string; isEmpty: boolean }[] }> | null = null;
  let pendingRef: Promise<{ number: number; name: string }> | null = null;
  let writeLock: Promise<unknown> = Promise.resolve();
  const serializeWrite = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = writeLock.then(fn, fn);
    writeLock = result.then(() => undefined, () => undefined);
    return result;
  };
  const readGrid = async (dev: Awaited<ReturnType<DriverCtx['transport']>>): Promise<GridCell[]> => {
    const frames = await dev.request(buildGetGridLayout({ modelId: MODEL_ID }), {
      timeoutMs: dev.slow ? 5000 : 2500,
      match: (received) => received.some((frame) => isGetGridLayoutResponse(frame, MODEL_ID)),
    });
    const frame = frames.find((f) => isGetGridLayoutResponse(f, MODEL_ID));
    if (!frame) throw new Error('No Axe-Fx II XL grid response');
    return parseGetGridLayoutResponse(frame, MODEL_ID);
  };
  const writeWithAck = async (dev: Awaited<ReturnType<DriverCtx['transport']>>, frame: number[], fn: number, allowMissing = false): Promise<boolean> => {
    const matches = (reply: number[]) => reply[4] === MODEL_ID && reply[5] === 0x64 && reply[6] === fn;
    let frames: number[][];
    try {
      frames = await dev.request(frame, {
        timeoutMs: dev.slow ? 5000 : allowMissing ? 800 : 2500,
        match: (received) => received.some(matches),
      });
    } catch (error) {
      if (allowMissing && isTransportTimeout(error)) return false;
      throw error;
    }
    const response = frames.find(matches);
    if (!response) {
      if (allowMissing) return false;
      throw new Error(`Axe-Fx II XL did not acknowledge operation 0x${fn.toString(16)}; outcome unknown`);
    }
    const status = parseAxeFxIIStatusResponse(response, MODEL_ID, fn);
    if (!status.ok) throw new Error(`Axe-Fx II XL rejected operation 0x${fn.toString(16)} (code ${status.resultCode})`);
    return true;
  };
  const readNumber = async (dev: Awaited<ReturnType<DriverCtx['transport']>>): Promise<number> => {
    const frames = await dev.request(buildGetPresetNumber({ modelId: MODEL_ID }), {
      timeoutMs: dev.slow ? 5000 : 2500,
      match: (received) => received.some((frame) => isGetPresetNumberResponse(frame, MODEL_ID)),
    });
    const frame = frames.find((f) => isGetPresetNumberResponse(f, MODEL_ID));
    if (!frame) throw new Error('No valid Axe-Fx II XL current-preset response');
    const { presetNumber } = parseGetPresetNumberResponse(frame, MODEL_ID);
    if (presetNumber >= PRESET_COUNT) throw new RangeError(`Invalid Axe-Fx II XL current preset: ${presetNumber}`);
    return presetNumber;
  };
  const readStoredName = async (dev: Awaited<ReturnType<DriverCtx['transport']>>, location: number): Promise<string> => {
    const request = buildGetStoredPresetName(location, { modelId: MODEL_ID });
    const matches = (frame: number[]) => {
      try { parseGetStoredPresetNameResponse(frame, location, MODEL_ID); return true; }
      catch { return false; }
    };
    const frames = await dev.request(request, {
      timeoutMs: dev.slow ? 5000 : 2500,
      match: (received) => received.some(matches),
    });
    const frame = frames.find(matches);
    if (!frame) throw new Error(`Could not read preset name at location ${location}`);
    return parseGetStoredPresetNameResponse(frame, location, MODEL_ID);
  };
  const readBlockStates = async (dev: Awaited<ReturnType<DriverCtx['transport']>>, placed: number[]) => {
    const frames = await dev.request(buildQueryStates({ modelId: MODEL_ID }), {
      timeoutMs: dev.slow ? 5000 : 2500,
      match: (received) => received.some((frame) => isQueryStatesResponse(frame, MODEL_ID)),
    });
    const frame = frames.find((f) => isQueryStatesResponse(f, MODEL_ID));
    if (!frame) throw new Error('No Axe-Fx II XL block-state response');
    const records = parseQueryStatesResponse(frame, MODEL_ID);
    if (new Set(records.map((record) => record.state28)).size !== records.length) throw new Error('Ambiguous Axe-Fx II XL block states');
    return mapQueryStatesToBlocks(records, placed);
  };
  const readBlockState = async (dev: Awaited<ReturnType<DriverCtx['transport']>>, placed: number[], eid: number) => {
    const state = (await readBlockStates(dev, placed)).find((s) => s.effectId === eid);
    if (!state) throw new Error(`No live state for ${BLOCK_BY_ID[eid]?.name ?? eid}`);
    return state;
  };
  const placedBlockIds = (cells: GridCell[]) =>
    [...new Set(cells.map((cell) => cell.blockId).filter((id) => id !== 0 && (id < 200 || id > 235)))];
  const readParam = async (dev: Awaited<ReturnType<DriverCtx['transport']>>, target: { effectId: number; paramId: number }) => {
    const frames = await dev.request(buildGetBlockParameterValue(target, { modelId: MODEL_ID }), {
      timeoutMs: dev.slow ? 5000 : 2500,
      match: (received) => received.some((frame) => isGetBlockParameterResponse(frame, target, MODEL_ID)),
    });
    const frame = frames.find((f) => isGetBlockParameterResponse(f, target, MODEL_ID));
    if (!frame) throw new Error('No matching parameter response');
    return parseGetBlockParameterResponseChecked(frame, target, MODEL_ID);
  };
  /** Runs one block write with the preset and block presence checked on both sides. */
  const writeBlock = <T>(eid: number, write: (dev: Awaited<ReturnType<DriverCtx['transport']>>, placed: number[]) => Promise<T>) =>
    serializeWrite(async () => {
      const dev = await ctx.transport();
      const before = await readNumber(dev);
      const placed = placedBlockIds(await readGrid(dev));
      if (!placed.includes(eid)) throw new Error(`${BLOCK_BY_ID[eid]?.name ?? eid} is not in the active preset`);
      if (await readNumber(dev) !== before) throw new Error('Preset changed before editing the block');
      const result = await write(dev, placed);
      if (await readNumber(dev) !== before) throw new Error('Preset changed while editing the block; reload the preset');
      return result;
    });
  const writeBypass = (eid: number, bypassed: boolean) => {
    if (!BLOCK_BY_ID[eid]?.canBypass) throw new RangeError(`Block cannot be bypassed: ${eid}`);
    if (typeof bypassed !== 'boolean') throw new TypeError('Bypass state must be a boolean');
    return writeBlock(eid, async (dev, placed) => {
      await dev.sendQueued(buildSetBlockBypass(eid, bypassed, { modelId: MODEL_ID }));
      const state = await readBlockState(dev, placed, eid);
      return { ok: state.engaged !== bypassed };
    });
  };
  const capabilities: DriverCapabilities = {
    slotModel: 'grid',
    grid: { rows: 4, cols: 12 },
    gridEdit: true,
    scenes: 0,
    channels: false,
    presetDump: false,
    presetConvert: false,
    blockParamDecode: false,
    telemetry: { tuner: false, outputMeters: false, cpu: false, graphCurves: false },
    fcModel: false,
    fcLiveRead: false,
    modBind: false,
    cabIrs: false,
    editorLayouts: false,
    blockVisuals: true,
    blockState: true,
    supportsSave: true,
    selfDescribe: false,
    cacheImport: false,
    fullCapture: false,
    deviceEditPush: false,
    deviceEditWatch: false,
  };

  return {
    modelId: MODEL_ID,
    key: 'axe2xl',
    name: 'Axe-Fx II XL',
    capabilities,
    presetCount: PRESET_COUNT,
    presetRef() {
      if (pendingRef) return pendingRef;
      const read = async () => {
        const dev = await ctx.transport();
        const number = await readNumber(dev);
        const nameFrames = await dev.request(buildGetPresetName({ modelId: MODEL_ID }), {
          timeoutMs: dev.slow ? 5000 : 2500,
          match: (frames) => frames.some((frame) => isGetPresetNameResponse(frame, MODEL_ID)),
        });
        const nameFrame = nameFrames.find((frame) => isGetPresetNameResponse(frame, MODEL_ID));
        if (!nameFrame) throw new Error('No Axe-Fx II XL preset name response');
        return { number, name: parseGetPresetNameResponse(nameFrame, MODEL_ID) };
      };
      pendingRef = read().finally(() => { pendingRef = null; });
      return pendingRef;
    },
    async blockParams(eid: number): Promise<BlockParamsDTO> {
      const block = BLOCK_BY_ID[eid];
      if (!Number.isInteger(eid) || !block) throw new RangeError(`Unknown Axe-Fx II XL block: ${eid}`);
      const dev = await ctx.transport();
      const before = await readNumber(dev);
      const gridFrames = await dev.request(buildGetGridLayout({ modelId: MODEL_ID }), {
        timeoutMs: dev.slow ? 5000 : 2500,
        match: (frames) => frames.some((frame) => isGetGridLayoutResponse(frame, MODEL_ID)),
      });
      const gridFrame = gridFrames.find((frame) => isGetGridLayoutResponse(frame, MODEL_ID));
      if (!gridFrame) throw new Error('No Axe-Fx II XL grid response');
      const placed = placedBlockIds(parseGetGridLayoutResponse(gridFrame, MODEL_ID));
      if (!placed.includes(eid)) throw new Error(`${block.name} is not in the active preset`);
      const state = await readBlockState(dev, placed, eid);
      const frames = await dev.request(buildGetAllParams(eid, { modelId: MODEL_ID }), {
        timeoutMs: dev.slow ? 8000 : 5000,
        quietMs: dev.slow ? 1500 : 500,
        owns: (frame) => frame[4] === MODEL_ID && frame[5] !== undefined && [0x74, 0x75, 0x76].includes(frame[5]),
        match: (received) => isGetAllParamsResponseComplete(received, eid, MODEL_ID),
      });
      const dump = parseGetAllParamsResponse(frames, eid, MODEL_ID);
      const wahValues = new Map<number, { value: number; raw: number } | null>();
      if (block.groupCode === 'WAH') {
        for (const paramId of [1, 2, 3, 4]) {
          try {
            const response = await readParam(dev, { effectId: eid, paramId });
            const match = (paramId >= 3 ? /^(\d+(?:\.\d+)?)$/i : /^(\d+(?:\.\d+)?)\s*(hz|khz)?$/i).exec(response.label.trim());
            if (!match) throw new Error(`Unexpected parameter label ${JSON.stringify(response.label)}`);
            const value = Number(match[1]) * (match[2]?.toLowerCase() === 'khz' ? 1000 : 1);
            if (!Number.isFinite(value) || (paramId >= 3 ? value < 0 : value <= 0)) throw new Error('Invalid parameter value');
            wahValues.set(paramId, { value, raw: response.value });
          } catch (error) {
            console.warn(`[forgefx] Axe-Fx II XL: unable to read ${block.name} parameter ${paramId}`, error);
            wahValues.set(paramId, null);
          }
        }
        const finalState = await readBlockState(dev, placed, eid);
        if (finalState.channel !== state.channel) throw new Error('Block channel changed while reading parameters');
      }
      if (await readNumber(dev) !== before) throw new Error('Preset changed while reading block parameters');
      const allParams: readonly AxeFxIIParam[] = Object.values(KNOWN_PARAMS);
      const catalog = allParams.filter((p) => p.groupCode === block.groupCode);
      const slug = catalog[0]?.block ?? block.name.replace(/\s+\d+$/, '').toLowerCase();
      const hasChannels = AXEFX2_DESCRIPTOR.capabilities.channel_blocks?.includes(slug) ?? false;
      if (hasChannels && (dump.itemCount === 0 || dump.itemCount % 2 !== 0)) throw new Error(`Invalid channel data for ${block.name}`);
      const stride = hasChannels ? dump.itemCount / 2 : dump.itemCount;
      const offset = hasChannels && state.channel === 'Y' ? stride : 0;
      const byId = new Map(catalog.map((p) => [p.paramId, p]));
      const named: NamedParam[] = [];
      const enums: EnumParam[] = [];
      let type: BlockParamsDTO['type'] = null;
      let bypassMode: NonNullable<BlockParamsDTO['blockState']>['bypassMode'] = null;
      const unavailableParams: { id: number; name: string }[] = [];
      const units: Record<string, string> = { db: 'dB', hz: 'Hz', ms: 'ms', percent: '%', degrees: '°' };
      for (let id = 0; id < stride; id++) {
        const p = byId.get(id);
        if (!p) continue;
        const wire = dump.values[offset + id];
        if (wire === undefined) throw new Error(`Missing parameter ${id} for ${block.name}`);
        const name = p.xmlLabel ?? p.name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
        if (p.name === 'bypass' && block.canBypass) {
          enums.push({ id, name, value: state.engaged ? 0 : 1, options: [{ value: 0, label: 'Engaged' }, { value: 1, label: 'Bypassed' }] });
          continue;
        }
        if (wahValues.has(id)) {
          const value = wahValues.get(id);
          if (!value) unavailableParams.push({ id, name });
          else named.push({ id, name, value: value.value, norm: value.raw / 65535, ...(id <= 2 ? { unit: 'Hz' } : {}), modifierAssignable: p.modifierAssignable === true });
          continue;
        }
        if (wire === null) { unavailableParams.push({ id, name }); continue; }
        if (p.controlType === 'select' || p.controlType === 'switch') {
          const options = p.enumValues ? Object.entries(p.enumValues).map(([v, label]) => ({ value: Number(v), label }))
            : p.controlType === 'switch' ? [{ value: 0, label: 'Off' }, { value: 1, label: 'On' }] : [];
          if (p.name === 'effect_type') type = { value: wire, name: p.enumValues?.[wire] ?? `Type ${wire} (raw)` };
          if (p.name === 'bypass_mode' && options.length >= 2) {
            bypassMode = { paramId: id, value: wire, options: options.map((o) => ({ ...o, muting: isMutingBypassMode(o.label) })) };
          }
          enums.push({ id, name, value: wire, options });
        } else {
          const kind = resolveParamKind('axe-fx-ii', p.block, p.name);
          const value = kind.decodeWire?.(wire);
          const decoded = typeof value === 'number' && Number.isFinite(value);
          named.push({
            id, name, value: decoded ? value : wire,
            norm: wire / 65535,
            unit: typeof value === 'number' ? units[kind.unit] : 'raw',
            // Axis formats a knob only when min/max are present (format.ts paramValue/paramUnit).
            ...(decoded && kind.displayMin !== undefined && kind.displayMax !== undefined
              ? { min: kind.displayMin, max: kind.displayMax }
              : {}),
            modifierAssignable: p.modifierAssignable === true,
          });
        }
      }
      if (!named.length && !enums.length && !unavailableParams.length) {
        for (let id = 0; id < stride; id++) {
          const wire = dump.values[offset + id];
          if (wire === undefined) throw new Error(`Missing parameter ${id} for ${block.name}`);
          if (wire === null) { unavailableParams.push({ id, name: `Parameter ${id}` }); continue; }
          named.push({ id, name: `Parameter ${id}`, value: wire, norm: wire / 65535, unit: 'raw' });
        }
      }
      const visuals: NonNullable<BlockParamsDTO['visuals']> = block.groupCode === 'WAH' && [1, 2, 3].every((id) => wahValues.get(id))
        ? [{ key: 'response', kind: 'response', title: 'Wah response', mode: 'wah', roles: { freqStart: 1, freqStop: 2, q: 3 } }]
        : [];
      return { block: block.name, slug, page: -1, named, enums, type, blockState: { sceneIgnore: null, bypassMode }, activeChannel: hasChannels ? state.channel : undefined, bypassed: !state.engaged, unavailableParams, visuals };
    },
    async readModifier(eid: number, paramId: number) {
      const block = BLOCK_BY_ID[eid];
      const allParams: readonly AxeFxIIParam[] = Object.values(KNOWN_PARAMS);
      if (!Number.isInteger(eid) || !block || !Number.isInteger(paramId) ||
          !allParams.some((p) => p.groupCode === block.groupCode && p.paramId === paramId && p.modifierAssignable)) {
        throw new RangeError('Unknown or non-assignable Axe-Fx II XL parameter');
      }
      const dev = await ctx.transport();
      const before = await readNumber(dev);
      const target = { effectId: eid, paramId };
      const readField = async (field: number) => {
        const frames = await dev.request(buildGetModifierValue(target, field, { modelId: MODEL_ID }), {
          timeoutMs: dev.slow ? 5000 : 2500,
          match: (received) => received.some((frame) => {
            try { parseGetModifierValueResponse(frame, target, field, MODEL_ID); return true; }
            catch { return false; }
          }),
        });
        for (const frame of frames) {
          try { return parseGetModifierValueResponse(frame, target, field, MODEL_ID); }
          catch { /* Other MIDI traffic is not the requested response. */ }
        }
        throw new Error(`Could not read modifier field ${field}`);
      };
      const fields = [await readField(0)];
      if (fields[0]!.value !== 0) {
        for (let field = 1; field <= 14; field++) fields.push(await readField(field));
        if (fields[8]!.value !== eid || fields[9]!.value !== paramId) throw new Error('Modifier target changed while reading');
        const source = await readField(0);
        if (source.value !== fields[0]!.value || source.label !== fields[0]!.label) throw new Error('Modifier source changed while reading');
      }
      if (await readNumber(dev) !== before) throw new Error('Preset changed while reading modifier');
      return { fields };
    },
    async storedPresetName(location: number) {
      const name = await readStoredName(await ctx.transport(), location);
      return { number: location, name };
    },
    blocksCatalog() {
      const params: readonly AxeFxIIParam[] = Object.values(KNOWN_PARAMS);
      return placeableBlocks.map((block) => {
        const blockParams = params.filter((param) => param.groupCode === block.groupCode);
        const slug = blockParams[0]?.block ?? block.name.replace(/\s+\d+$/, '').toLowerCase();
        const type = blockParams.find((param) => param.name === 'effect_type');
        return {
          slug,
          family: slug,
          instance: (IDS_BY_GROUP[block.groupCode]?.indexOf(block.id) ?? -1) + 1,
          name: block.name,
          page: block.id,
          paramCount: blockParams.length,
          typeCount: Object.keys(type?.enumValues ?? {}).length,
        };
      });
    },
    async selectPreset(location: number) {
      if (!Number.isInteger(location) || location < 0 || location >= PRESET_COUNT) {
        throw new RangeError(`Invalid Axe-Fx II XL preset location: ${location}`);
      }
      const dev = await ctx.transport();
      await dev.sendQueued(buildSwitchPreset(location, { modelId: MODEL_ID }), 150);
      return { ok: true, confirmed: false };
    },
    placeCell(row: number, col: number, blockId: number) {
      return serializeWrite(async () => {
        const frame = buildSetGridCell({ row, col, blockId, modelId: MODEL_ID });
        if (blockId !== 0 && !placeableIds.has(blockId) && (blockId < 200 || blockId > 235)) {
          throw new RangeError(`Unknown Axe-Fx II XL block: ${blockId}`);
        }
        const dev = await ctx.transport();
        const before = await readNumber(dev);
        const cells = await readGrid(dev);
        const target = cells.find((c) => c.row === row && c.col === col);
        if (!target) throw new Error('Grid position not found');
        if (target.blockId === blockId) return { ok: true };
        if (blockId !== 0 && cells.some((c) => c.blockId === blockId)) throw new Error('Block is already placed in the grid');
        if (blockId !== 0 && target.blockId !== 0) throw new Error('Grid position is already occupied');
        if (await readNumber(dev) !== before) throw new Error('Preset changed before editing grid');
        await writeWithAck(dev, frame, 0x05);
        const after = await readGrid(dev);
        if (await readNumber(dev) !== before || after.find((c) => c.row === row && c.col === col)?.blockId !== blockId) {
          throw new Error('Could not confirm grid edit; reload the preset');
        }
        ctx.emit({ type: 'changed', scope: 'grid' });
        return { ok: true, acked: true };
      });
    },
    cable(srcRow: number, srcCol: number, destRow: number, connect: boolean) {
      return serializeWrite(async () => {
        const frame = buildSetCellRouting({ srcRow, srcCol, dstRow: destRow, dstCol: srcCol + 1, connect, modelId: MODEL_ID });
        if (typeof connect !== 'boolean') throw new TypeError('Cable action must be a boolean');
        const dev = await ctx.transport();
        const before = await readNumber(dev);
        const cells = await readGrid(dev);
        const src = cells.find((c) => c.row === srcRow && c.col === srcCol);
        const dst = cells.find((c) => c.row === destRow && c.col === srcCol + 1);
        if (!src?.blockId || !dst?.blockId) throw new Error('Both cable endpoints must contain a block or shunt');
        const mask = 1 << (srcRow - 1);
        if (!!(dst.routingFlags & mask) === connect) return { ok: true };
        if (await readNumber(dev) !== before) throw new Error('Preset changed before editing cable');
        const acked = await writeWithAck(dev, frame, 0x06, true);
        const after = await readGrid(dev);
        const confirmed = after.find((c) => c.row === destRow && c.col === srcCol + 1);
        if (await readNumber(dev) !== before || !confirmed || !!(confirmed.routingFlags & mask) !== connect) {
          throw new Error('Could not confirm cable edit; reload the preset');
        }
        ctx.emit({ type: 'changed', scope: 'grid' });
        return { ok: true, acked };
      });
    },
    /** Writes raw wire values (fn 0x02), so no display calibration is needed; `continuous` values are the
     *  same 0..1 norm blockParams reports. The value is read back before the write is reported as done. */
    async setParam(eid: number, paramId: number, value: number, continuous: boolean) {
      const block = BLOCK_BY_ID[eid];
      const allParams: readonly AxeFxIIParam[] = Object.values(KNOWN_PARAMS);
      const param = block && allParams.find((p) => p.groupCode === block.groupCode && p.paramId === paramId);
      if (!param) throw new RangeError(`Unknown Axe-Fx II XL parameter: ${eid}/${paramId}`);
      if (param.name === 'bypass') return writeBypass(eid, value === 1);
      const discrete = param.controlType === 'select' || param.controlType === 'switch';
      if (discrete === continuous) throw new RangeError(`Wrong value kind for parameter ${paramId}`);
      if (discrete) {
        const allowed = param.enumValues ? value in param.enumValues : param.controlType === 'switch' && (value === 0 || value === 1);
        if (!Number.isInteger(value) || !allowed) throw new RangeError(`Invalid option for parameter ${paramId}: ${value}`);
      } else if (!(value >= 0 && value <= 1)) {
        throw new RangeError(`Parameter value out of range (0..1): ${value}`);
      }
      const wire = discrete ? value : Math.min(65534, Math.round(value * 65535));
      const target = { effectId: eid, paramId };
      return writeBlock(eid, async (dev) => {
        const previous = (await readParam(dev, target)).value;
        if (previous === wire) return { ok: true };
        await dev.sendQueued(buildSetBlockParameterValueInteger(target, wire, { modelId: MODEL_ID }));
        const current = (await readParam(dev, target)).value;
        // The device may round a knob to its own step; an unchanged value after a larger move is a refusal.
        const ok = current === wire || (!discrete && (current !== previous || Math.abs(wire - previous) <= 655));
        // A new effect type resets the block's other settings; the wah curve (params 1-3) is drawn from
        // device-rendered values, which only a re-read provides.
        if (ok && (param.name === 'effect_type' || (param.groupCode === 'WAH' && paramId <= 3))) {
          ctx.emit({ type: 'changed', scope: 'grid' });
        }
        return { ok };
      });
    },
    /** Stores the edit buffer to slot `n` (fn 0x1D). This overwrites device flash, so a missing
     *  acknowledgement is an error rather than an assumed success. */
    async store(n: number) {
      if (!Number.isInteger(n) || n < 0 || n >= PRESET_COUNT) throw new RangeError(`Invalid preset location: ${n}`);
      return serializeWrite(async () => {
        await writeWithAck(await ctx.transport(), buildStorePreset(n, { modelId: MODEL_ID }), 0x1d);
        return { ok: true, acked: true, location: n };
      });
    },
    async setBypass(eid: number, bypassed: boolean) {
      return writeBypass(eid, bypassed);
    },
    scanPresets() {
      if (pendingScan) return pendingScan;
      const scan = async () => {
        const dev = await ctx.transport();
        const presets: { location: number; code: string; name: string; isEmpty: boolean }[] = [];
        for (let location = 0; location < PRESET_COUNT; location++) {
          const name = await readStoredName(dev, location);
          presets.push({ location, code: String(location + 1).padStart(3, '0'), name, isEmpty: !name });
        }
        return { count: presets.length, presets };
      };
      pendingScan = scan().finally(() => { pendingScan = null; });
      return pendingScan;
    },
    /** Live bypass state of the placed blocks (GET /preset/blocks), merged into the grid by effectId. */
    async placedBlocks(): Promise<PresetBlockDTO[]> {
      const dev = await ctx.transport();
      const cells = await readGrid(dev);
      const placed = placedBlockIds(cells);
      const states = await readBlockStates(dev, placed);
      return placed.map((eid) => {
        const cell = cells.find((c) => c.blockId === eid)!;
        const name = BLOCK_BY_ID[eid]?.name ?? `0x${eid.toString(16)}`;
        const state = states.find((s) => s.effectId === eid);
        return {
          slug: name.replace(/\s+\d+$/, '').toLowerCase(),
          name,
          effectId: eid,
          row: cell.row - 1,
          col: cell.col - 1,
          fromRows: [0, 1, 2, 3].filter((row) => (cell.routingFlags & (1 << row)) !== 0),
          bypassed: state ? !state.engaged : null,
          channel: null,
        };
      });
    },
    async grid(): Promise<PresetGridDTO> {
      const dev = await ctx.transport();
      const opts = { modelId: MODEL_ID };
      const gridFrames = await dev.request(buildGetGridLayout(opts), {
        timeoutMs: dev.slow ? 5000 : 2500,
        quietMs: 80,
        match: (frames) => frames.some((frame) => isGetGridLayoutResponse(frame, MODEL_ID)),
      });
      const gridFrame = gridFrames.find((frame) => isGetGridLayoutResponse(frame, MODEL_ID));
      if (!gridFrame) throw new Error('No Axe-Fx II XL grid response');

      const nameFrames = await dev.request(buildGetPresetName(opts), {
        timeoutMs: dev.slow ? 5000 : 2500,
        quietMs: 80,
        match: (frames) => frames.some((frame) => isGetPresetNameResponse(frame, MODEL_ID)),
      });
      const nameFrame = nameFrames.find((frame) => isGetPresetNameResponse(frame, MODEL_ID));
      if (!nameFrame) throw new Error('No Axe-Fx II XL preset name response');

      const cells = parseGetGridLayoutResponse(gridFrame, MODEL_ID)
        .filter((cell) => cell.blockId !== 0)
        .map((cell) => {
          const block = BLOCK_BY_ID[cell.blockId];
          const isShunt = cell.blockId >= 200 && cell.blockId <= 235;
          return {
            row: cell.row - 1,
            col: cell.col - 1,
            effectId: cell.blockId,
            name: isShunt ? 'Shunt' : block?.name ?? `0x${cell.blockId.toString(16)}`,
            isShunt,
            routeFlag: cell.routingFlags,
            fromRows: [0, 1, 2, 3].filter((row) => (cell.routingFlags & (1 << row)) !== 0),
            ...(block ? { slug: block.name.replace(/\s+\d+$/, '').toLowerCase() } : {}),
          };
        });
      return {
        model: 'axe2xl',
        name: parseGetPresetNameResponse(nameFrame, MODEL_ID),
        crcValid: false,
        rows: 4,
        cols: 12,
        scenes: [],
        cells,
        source: 'dump',
      };
    },
  };
}
