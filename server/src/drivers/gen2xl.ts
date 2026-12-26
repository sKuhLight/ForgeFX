// Experimental Axe-Fx II XL reader. The XL+ descriptor is not model-aware, so only
// the independently addressable grid and name queries are exposed until verified.
import {
  BLOCK_BY_ID,
  MODEL_IDS,
  buildGetGridLayout,
  buildGetPresetName,
  isGetGridLayoutResponse,
  isGetPresetNameResponse,
  parseGetGridLayoutResponse,
  parseGetPresetNameResponse,
} from 'forgefx-midi/gen2/axe-fx-ii';
import type { DeviceDriver, DriverCapabilities, DriverCtx, PresetGridDTO } from './types.js';

const MODEL_ID = MODEL_IDS['axe-fx-ii-xl'];

export function createGen2XlDriver(ctx: DriverCtx): DeviceDriver {
  const capabilities: DriverCapabilities = {
    slotModel: 'grid',
    grid: { rows: 4, cols: 12 },
    gridEdit: false,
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
    blockVisuals: false,
    supportsSave: false,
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
        .filter((cell) => cell.blockId !== 0 && (cell.blockId < 200 || cell.blockId > 235))
        .map((cell) => {
          const block = BLOCK_BY_ID[cell.blockId];
          return {
            row: cell.row - 1,
            col: cell.col - 1,
            effectId: cell.blockId,
            name: block?.name ?? `0x${cell.blockId.toString(16)}`,
            isShunt: false,
            routeFlag: 0,
            fromRows: [],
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
