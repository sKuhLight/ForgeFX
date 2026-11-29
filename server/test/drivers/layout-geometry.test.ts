// WP10 Stage 3a: the served source geometry (`?geometry=1`) and its diagnostics. Mocked transport, NO hardware —
// same idiom as param-scope.test.ts / block-visuals.test.ts.
//
// The suite pins:
//   • FM3 AMP type 0 + EQ type 0 with geometry: 10 pages each with a stable id, the layout `source` (fm3 / FM3-Edit
//     1.07.15 / schema 1 / family revision / codec version), `selection` (16-hex id, firmware + firmwareSource,
//     variant, selector ordinals) and a 16-hex served `revision`;
//   • the Ideal page's Boost control resolves to its SOURCE px rect {305,162,83,55} (§3 table, hand-copied);
//   • WITHOUT the flag the layout is the pre-WP10 payload: none of the new fields anywhere, and removing the
//     geometry fields from the geometry response gives back exactly the classic one;
//   • the served revision changes with the firmware level (11.0 vs 12.0 on the same unit);
//   • AM4 has no editor geometry: no `source` / `selection` / `revision`, no page geometry, capability false;
//   • both surfaces pass `?geometry=1` through, and GET /diag/layout/:eid is 403 without the dev-hook opt-in and
//     serves the resolved occurrence dump with it (app ↔ router parity).
import { profileForModel, am4LayoutFor, layoutFrom, layoutFirmwareLevel, layoutResolvedFirmwareLevel, type DeviceLayout, type DeviceProfile } from '../../src/devices.js';
import type { BlockParamsDTO, BlockParamsOpts, DeviceDriver, DriverCapabilities } from '../../src/drivers/types.js';
import { __createRegistryForTest } from '../../src/drivers/registry.js';
import { createRouter } from '../../src/runtime/router.js';
import * as store from '../../src/store.js';
import { buildTestApp, firmwareVersionReply } from '../helpers/api.js';
import { blockBulkFrames, compactHex, eidOfSlug, enc14, mockBlockDevice, sysex } from '../helpers/blockRead.js';
import { MockTransport, assert, assertEqual, handshakeReply, isIdentifyBroadcast } from '../helpers/mock.js';
import { createModernFractalCodec } from 'forgefx-midi/gen3/axe-fx-iii';
import { FM3_EDITOR_GEOMETRY, type DeviceEditorLayouts, type EditorBlockLayout } from 'forgefx-midi/gen3/fm3';
import { VERSION as CODEC_VERSION } from 'forgefx-midi';
import { AM4_EDITOR_GEOMETRY } from 'forgefx-midi/am4';

export const LAYOUT_GEOMETRY_CASE_COUNT = 10;

const FM3 = 0x11;
const AMP = eidOfSlug('amp');
const DELAY = eidOfSlug('delay');
const HEX16 = /^[0-9a-f]{16}$/;

/** Every field WP10 (or the geometry resolver) adds to the wire layout: absent without `?geometry=1`. */
const GEOMETRY_KEYS = new Set(['id', 'layoutName', 'geometry', 'index', 'ord', 'span', 'oid', 'geo', 'synthetic', 'revision', 'selection', 'source']);

const pid = (family: string, name: string): number => {
  const p = profileForModel(FM3).params[family]?.find((x) => x.name === name);
  if (!p) throw new Error(`FM3: no ${family}.${name}`);
  return p.paramId;
};

/** Every key path a WP10 geometry field appears at in `value` (recursive; arrays by index). */
function geometryKeys(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => geometryKeys(v, `${path}[${i}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    [...(GEOMETRY_KEYS.has(k) ? [`${path}.${k}`] : []), ...geometryKeys(v, `${path}.${k}`)]);
}

/** Remove the WP10 geometry fields from a served layout (what the geometry response carries beyond the classic one). */
function withoutGeometry(layout: DeviceLayout): DeviceLayout {
  const copy = JSON.parse(JSON.stringify(layout)) as DeviceLayout;
  delete copy.source;
  delete copy.selection;
  delete copy.revision;
  for (const page of copy.pages) {
    delete page.id;
    delete page.layoutName;
    delete page.geometry;
    for (const row of page.rows) {
      delete row.index;
      for (const c of row.controls) for (const k of GEOMETRY_KEYS) delete (c as Record<string, unknown>)[k];
    }
    for (const c of page.pageControls ?? []) for (const k of GEOMETRY_KEYS) delete (c as Record<string, unknown>)[k];
  }
  return copy;
}

/** The FM3 AMP body (type 0, EQ type 0) of one mocked unit reading `fw`. */
async function amp(fw: { major: number; minor: number }, geometry: boolean): Promise<BlockParamsDTO> {
  const prof = profileForModel(FM3);
  const values = new Array<number>(prof.rangeSections.DISTORT!.stride!).fill(0);
  values[pid('DISTORT', 'DISTORT_TYPE')] = 0;
  values[pid('DISTORT', 'DISTORT_EQTYPE')] = 0;
  const { driver } = mockBlockDevice(prof, { [AMP]: { values } }, { firmware: fw });
  return (await driver.blockParams(AMP, { geometry })) as BlockParamsDTO;
}

/** The controls of `page` (rows first, then the page-level ones). */
const controlsOf = (page: DeviceLayout['pages'][number]) => [...page.rows.flatMap((r) => r.controls), ...(page.pageControls ?? [])];

/** One occurrence of a served layout by its stable id. */
const occurrence = (layout: DeviceLayout, oid: string) => layout.pages.flatMap(controlsOf).find((c) => c.oid === oid);

/** The FM3 DELAY body (type 0, time 0 unless overridden) of one mocked unit reading `fw`, geometry on. */
async function delay(
  fw: { major: number; minor: number },
  opts: { type?: number; time?: number; observe?: boolean; generic?: boolean } = {},
): Promise<BlockParamsDTO> {
  const prof = profileForModel(FM3);
  const values = new Array<number>(prof.rangeSections.DELAY!.stride!).fill(0);
  values[pid('DELAY', 'DELAY_TYPE')] = opts.type ?? 0;
  values[pid('DELAY', 'DELAY_TIME')] = opts.time ?? 0;
  const { driver } = mockBlockDevice(prof, { [DELAY]: { values } }, { firmware: fw });
  return (await driver.blockParams(DELAY, {
    geometry: true,
    ...(opts.observe !== undefined ? { observe: opts.observe } : {}),
    ...(opts.generic === true ? { generic: true } : {}),
  })) as BlockParamsDTO;
}

/** A registry over a scripted gen-3 unit: `fw` is the fn 0x08 reply ([major, minor]); null = a silent unit. */
async function firmwareRegistry(fw: readonly [number, number] | null): Promise<{ registry: ReturnType<typeof __createRegistryForTest>; mock: MockTransport }> {
  const mock = new MockTransport('serial', 'layout-firmware');
  mock.reply = (req) => {
    if (isIdentifyBroadcast(req)) return [handshakeReply(FM3)];
    if (fw && req[0] === 0xf0 && req[5] === 0x08) return [firmwareVersionReply(FM3, fw[0], fw[1])];
    return [];
  };
  const registry = __createRegistryForTest({ resolveConn: async () => ({ transport: 'serial', id: mock.label }), openConn: () => mock });
  await registry.detect();
  return { registry, mock };
}

/** A minimal driver capability set for the /diag/layout fake (the route only gates on layoutGeometry + blockParams). */
const DIAG_CAPS: DriverCapabilities = {
  slotModel: 'grid', grid: { rows: 4, cols: 12 }, gridEdit: true, scenes: 8, channels: true,
  presetDump: true, presetConvert: false, blockParamDecode: true,
  telemetry: { tuner: false, outputMeters: false, cpu: false, graphCurves: false },
  fcModel: false, fcLiveRead: false, modBind: false, cabIrs: false, editorLayouts: true, blockVisuals: true,
  paramScope: true, layoutGeometry: true, supportsSave: false, selfDescribe: false, cacheImport: false, fullCapture: false
};

export async function runLayoutGeometryTests(): Promise<void> {
  // ---- Case 1: FM3 AMP with geometry — source, selection, revision, 10 identified pages -----------
  {
    const r = await amp({ major: 12, minor: 0 }, true);
    const layout = r.layout!;
    assert(!!layout, 'FM3 AMP: a layout is served');
    assertEqual(layout.variantName, 'Amp GTE 8.00', 'FM3 AMP fw 12: the pinned amp variant');
    assertEqual(layout.pages.length, 10, 'FM3 AMP: 10 pages');
    for (const page of layout.pages) assert(typeof page.id === 'string' && page.id!.length > 0, `FM3 AMP: page ${page.name} has an id`);
    assertEqual(new Set(layout.pages.map((p) => p.id)).size, 10, 'FM3 AMP: the page ids are distinct');
    // source: the device + editor the geometry came from
    assert(!!layout.source, 'FM3 AMP: the layout carries its geometry source');
    assertEqual(layout.source!.device, 'fm3', 'FM3 AMP: source.device');
    assertEqual(layout.source!.editor, 'FM3-Edit', 'FM3 AMP: source.editor');
    assertEqual(layout.source!.editorVersion, '1.07.15', 'FM3 AMP: source.editorVersion');
    assertEqual(layout.source!.schema, 1, 'FM3 AMP: source.schema');
    assert(HEX16.test(layout.source!.revision), `FM3 AMP: source.revision is 16 hex (${layout.source!.revision})`);
    assert(typeof layout.source!.codecVersion === 'string' && layout.source!.codecVersion.length > 0, 'FM3 AMP: source.codecVersion');
    // selection: content identity + the firmware it was resolved on
    assert(!!layout.selection, 'FM3 AMP: the layout carries its selection');
    assert(HEX16.test(layout.selection!.id), `FM3 AMP: selection.id is 16 hex (${layout.selection!.id})`);
    assertEqual(layout.selection!.firmwareSource, 'running', 'FM3 AMP: selection.firmwareSource (a running firmware was read)');
    assertEqual(JSON.stringify(layout.selection!.firmware), JSON.stringify({ major: 12, minor: 0 }), 'FM3 AMP: selection.firmware');
    assertEqual(layout.selection!.variantName, layout.variantName, 'FM3 AMP: selection.variantName');
    assertEqual(layout.selection!.variantValue, layout.variantValue, 'FM3 AMP: selection.variantValue');
    assertEqual(layout.selection!.selectors.DISTORT_TYPE, 0, 'FM3 AMP: selection.selectors.DISTORT_TYPE');
    assertEqual(layout.selection!.selectors.DISTORT_EQTYPE, 0, 'FM3 AMP: selection.selectors.DISTORT_EQTYPE');
    // served revision
    assert(HEX16.test(layout.revision ?? ''), `FM3 AMP: revision is 16 hex (${layout.revision})`);
    console.log('  drivers/layout-geometry: FM3 AMP geometry — 10 page ids, source, selection, 16-hex revision');
  }

  // ---- Case 2: the Ideal page's Boost sits at its SOURCE px rect (§3) ------------------------------
  {
    const r = await amp({ major: 12, minor: 0 }, true);
    const ideal = r.layout!.pages.find((p) => p.name === 'Ideal');
    assert(!!ideal, 'FM3 AMP: the Ideal page is served');
    assertEqual(ideal!.geometry?.status, 'complete', 'FM3 AMP Ideal: geometry complete');
    assertEqual(JSON.stringify(ideal!.geometry?.canvas), JSON.stringify({ x: 300, y: 18, w: 972, h: 378 }), 'FM3 AMP Ideal: the FM3 canvas');
    const boost = controlsOf(ideal!).find((c) => c.paramName === 'DISTORT_BOOST');
    assert(!!boost, 'FM3 AMP Ideal: the Boost control is served');
    assertEqual(JSON.stringify(boost!.geo?.rect), JSON.stringify({ x: 305, y: 162, w: 83, h: 55 }), 'FM3 AMP Ideal: Boost rect = 305,162,83,55 (row 1, offsetY -70)');
    assertEqual(boost!.geo?.how, 'col', 'FM3 AMP Ideal: Boost is placed by column');
    assertEqual(boost!.geo?.region, 'parameters', 'FM3 AMP Ideal: Boost is in the parameters region');
    assertEqual(JSON.stringify({ col: boost!.placement?.col, offsetY: boost!.placement?.offsetY }), JSON.stringify({ col: 0, offsetY: -70 }), 'FM3 AMP Ideal: Boost keeps its source placement');
    console.log('  drivers/layout-geometry: FM3 AMP Ideal — Boost at 305,162,83,55, canvas 300,18,972,378');
  }

  // ---- Case 3: without the flag the layout is the pre-WP10 payload --------------------------------
  {
    const plain = (await amp({ major: 12, minor: 0 }, false)).layout!;
    const withGeo = (await amp({ major: 12, minor: 0 }, true)).layout!;
    assertEqual(geometryKeys(plain).join(','), '', 'FM3 AMP without ?geometry=1: no WP10 field anywhere');
    assertEqual(plain.selection, undefined, 'FM3 AMP without ?geometry=1: no selection');
    assertEqual(plain.source, undefined, 'FM3 AMP without ?geometry=1: no source');
    assertEqual(plain.revision, undefined, 'FM3 AMP without ?geometry=1: no revision');
    for (const page of plain.pages) {
      assertEqual(page.id, undefined, `FM3 AMP without ?geometry=1: page ${page.name} has no id`);
      assertEqual(page.geometry, undefined, `FM3 AMP without ?geometry=1: page ${page.name} has no geometry`);
    }
    // and the geometry payload minus its geometry fields IS the classic payload
    assertEqual(JSON.stringify(withoutGeometry(withGeo)), JSON.stringify(plain), 'FM3 AMP: ?geometry=1 only adds the geometry fields');
    console.log('  drivers/layout-geometry: without ?geometry=1 the response is the pre-WP10 payload (no id/ord/revision/geometry/selection)');
  }

  // ---- Case 4: firmware moves implicit-column rects; the revision follows TYPE, not knobs/observe/route --
  {
    const fw3 = (await delay({ major: 3, minor: 0 })).layout!;
    const fw12 = (await delay({ major: 12, minor: 0 })).layout!;
    assert(HEX16.test(fw3.revision ?? '') && HEX16.test(fw12.revision ?? ''), 'FM3 DELAY fw 3/12: both revisions are 16 hex');
    assert(fw3.revision !== fw12.revision, `FM3 DELAY: the served revision changes with the firmware (3.0 ${fw3.revision} vs 12.0 ${fw12.revision})`);
    // the same occurrence id moves: 12.00 creates Master Time, which shifts the implicit cursor by one column
    const feedback3 = occurrence(fw3, 'DELAY:0:0-time-fb/p.0.3');
    const feedback12 = occurrence(fw12, 'DELAY:0:0-time-fb/p.0.3');
    assert(!!feedback3 && !!feedback12, 'FM3 DELAY: the Feedback occurrence is served on both firmwares');
    assertEqual(feedback3!.paramName, 'DELAY_FEED', 'FM3 DELAY fw 3.0: p.0.3 is Feedback');
    assertEqual(feedback12!.paramName, 'DELAY_FEED', 'FM3 DELAY fw 12.0: p.0.3 is Feedback');
    assertEqual(JSON.stringify(feedback3!.geo?.rect), JSON.stringify({ x: 475, y: 50, w: 83, h: 136 }), 'FM3 DELAY fw 3.0: Feedback at 475 (cursor column 2)');
    assertEqual(JSON.stringify(feedback12!.geo?.rect), JSON.stringify({ x: 560, y: 50, w: 83, h: 136 }), 'FM3 DELAY fw 12.0: Feedback at 560 (Master Time added, cursor column 3)');
    assert(JSON.stringify(feedback3!.geo?.rect) !== JSON.stringify(feedback12!.geo?.rect), 'FM3 DELAY: at least one occurrence rect differs across the firmware');
    assert(!occurrence(fw3, 'DELAY:0:0-time-fb/p.0.2'), 'FM3 DELAY fw 3.0: no Master Time occurrence (gated control pruned)');
    assertEqual(occurrence(fw12, 'DELAY:0:0-time-fb/p.0.2')?.paramName, 'DELAY_MSTRTIME', 'FM3 DELAY fw 12.0: Master Time at p.0.2');

    // NEGATIVE — same type + firmware, different KNOB values: the selection and revision stay equal
    const quiet = (await delay({ major: 3, minor: 0 }, { time: 0 })).layout!;
    const loud = (await delay({ major: 3, minor: 0 }, { time: 30000 })).layout!;
    assertEqual(loud.selection!.id, quiet.selection!.id, 'FM3 DELAY: knob values do not change the selection');
    assertEqual(loud.revision, quiet.revision, 'FM3 DELAY: knob values do not change the served revision');

    // NEGATIVE — observe:false (the background read /diag/layout now uses) serves the same revision
    const observed = (await delay({ major: 3, minor: 0 })).layout!;
    const unobserved = (await delay({ major: 3, minor: 0 }, { observe: false })).layout!;
    assertEqual(unobserved.revision, observed.revision, 'FM3 DELAY: observe:false keeps the served revision');
    assertEqual(JSON.stringify(unobserved.selection), JSON.stringify(observed.selection), 'FM3 DELAY: observe:false keeps the selection');

    // NEGATIVE — the generic route serves the same layout revision as the classic one
    const generic = (await delay({ major: 3, minor: 0 }, { generic: true })).layout!;
    assertEqual(generic.revision, observed.revision, 'FM3 DELAY: ?generic=1 keeps the served revision');
    assertEqual(JSON.stringify(generic.selection), JSON.stringify(observed.selection), 'FM3 DELAY: ?generic=1 keeps the selection');

    // POSITIVE — a TYPE change re-picks the variant, so the selection and revision move
    const type0 = (await delay({ major: 3, minor: 0 }, { type: 0 })).layout!;
    const type1 = (await delay({ major: 3, minor: 0 }, { type: 1 })).layout!;
    assert(type0.selection!.id !== type1.selection!.id, 'FM3 DELAY: a type change changes the selection');
    assert(type0.revision !== type1.revision, 'FM3 DELAY: a type change changes the served revision');
    console.log('  drivers/layout-geometry: DELAY fw 3.0 vs 12.0 — p.0.3 Feedback 475→560 (new Master Time); revision reacts to type, not knobs/observe/generic');
  }

  // ---- Case 5: AM4 has no source geometry ---------------------------------------------------------
  {
    assertEqual(AM4_EDITOR_GEOMETRY, null, 'AM4: the codec ships no editor geometry');
    const layout = am4LayoutFor('amp', 0, undefined, { major: 1, minor: 0 });
    assert(!!layout, 'AM4 amp: a layout is served');
    assertEqual(layout!.source, undefined, 'AM4 amp: no source');
    assertEqual(layout!.selection, undefined, 'AM4 amp: no selection');
    assertEqual(layout!.revision, undefined, 'AM4 amp: no revision');
    assertEqual(geometryKeys(layout!).join(','), '', 'AM4 amp: no page/row/control geometry anywhere');
    const { app } = await buildTestApp(0x15);
    try {
      const caps = (await app.inject({ method: 'GET', url: '/device' })).json() as { capabilities: { layoutGeometry?: boolean } };
      assertEqual(caps.capabilities.layoutGeometry, false, 'AM4: capability layoutGeometry false');
    } finally {
      await app.close();
    }
    console.log('  drivers/layout-geometry: AM4 — no geometry, no source/selection/revision, capability false');
  }

  // ---- Case 6: both surfaces pass ?geometry=1 through; /diag/layout is dev-hook only --------------
  {
    const prof = profileForModel(FM3);
    const values = new Array<number>(prof.rangeSections.DISTORT!.stride!).fill(0);
    const { app, registry, mock } = await buildTestApp(FM3);
    const codec = createModernFractalCodec(FM3);
    const statusHex = compactHex(codec.buildStatusDump());
    mock.reply = (req) => {
      const h = compactHex(req);
      if (h === statusHex) return [sysex(FM3, 0x13, [...enc14(AMP), 0])];
      if (h === compactHex(codec.buildBlockBulkReadPoll(AMP))) return blockBulkFrames(FM3, AMP, values);
      return [];
    };
    const router = createRouter({ registry, store: store.defaultStore });
    // record what /diag/layout hands the driver: it must be a BACKGROUND read (observe:false), so a
    // diagnostic dump never retargets the FM3 device-edit watch.
    const active = await registry.driver();
    const realBlockParams = active.blockParams!.bind(active);
    const blockCalls: Array<{ eid: number; opts?: BlockParamsOpts }> = [];
    active.blockParams = async (eid: number, opts?: BlockParamsOpts) => {
      blockCalls.push({ eid, opts });
      return realBlockParams(eid, opts);
    };
    const savedHooks = process.env.FORGEFX_DEV_HOOKS;
    const savedNodeEnv = process.env.NODE_ENV;
    try {
      // geometry passthrough on both surfaces, byte-identical bodies
      const url = `/preset/blocks/${AMP}/params?geometry=1`;
      const res = await app.inject({ method: 'GET', url });
      assertEqual(res.statusCode, 200, 'app: ?geometry=1 → 200');
      const appBody = res.json() as BlockParamsDTO;
      assert(!!appBody.layout?.source, 'app: ?geometry=1 serves the layout source');
      assertEqual(appBody.layout!.source!.device, 'fm3', 'app: the geometry is the FM3 editor geometry');
      const routed = await router.handle('GET', url);
      assertEqual(routed.status, 200, 'router: ?geometry=1 → 200');
      assertEqual(routed.body as string, res.payload, 'router: ?geometry=1 body equals the app body');
      // the plain request on both surfaces carries no geometry
      const plainApp = (await app.inject({ method: 'GET', url: `/preset/blocks/${AMP}/params` })).json() as BlockParamsDTO;
      const plainRouter = await router.handle('GET', `/preset/blocks/${AMP}/params`);
      assertEqual(geometryKeys(plainApp.layout).join(','), '', 'app: the plain body has no WP10 field');
      assertEqual(plainRouter.body as string, JSON.stringify(plainApp), 'router: the plain body equals the app body');

      // the dev-hook route is refused without the opt-in (both surfaces)
      delete process.env.FORGEFX_DEV_HOOKS;
      const denied = await app.inject({ method: 'GET', url: `/diag/layout/${AMP}` });
      assertEqual(denied.statusCode, 403, 'app: /diag/layout without FORGEFX_DEV_HOOKS=1 → 403');
      const deniedRouted = await router.handle('GET', `/diag/layout/${AMP}`);
      assertEqual(deniedRouted.status, 403, 'router: /diag/layout without FORGEFX_DEV_HOOKS=1 → 403');
      assertEqual(deniedRouted.body as string, denied.payload, 'router: the refusal body equals the app body');

      // …and served with it
      process.env.FORGEFX_DEV_HOOKS = '1';
      delete process.env.NODE_ENV;
      const diag = await app.inject({ method: 'GET', url: `/diag/layout/${AMP}` });
      assertEqual(diag.statusCode, 200, 'app: /diag/layout with the dev hook → 200');
      const dump = diag.json() as {
        eid: number; selection: { id: string } | null; source: { device: string } | null; revision: string | null;
        pages: { name: string; id: string | null; status: string | null }[];
        occurrences: { oid: string | null; paramName: string | null; paramId: number | null; rect: { x: number; y: number; w: number; h: number } | null; how: string | null; issue: string | null; served: boolean; scope: string | null }[];
        catalog: { dials: number; selectors: number; served: number; pages: number; occurrences: number };
      };
      assertEqual(dump.eid, AMP, '/diag/layout: the effect id');
      assert(!!dump.selection && HEX16.test(dump.selection.id), '/diag/layout: the selection');
      assertEqual(dump.source?.device, 'fm3', '/diag/layout: the source device');
      assert(HEX16.test(dump.revision ?? ''), '/diag/layout: the served revision');
      assertEqual(dump.pages.length, 10, '/diag/layout: one entry per page');
      assert(dump.pages.every((p) => typeof p.id === 'string' && p.status === 'complete'), '/diag/layout: every page complete with its id');
      assert(dump.occurrences.length > 0, '/diag/layout: the occurrences');
      const boost = dump.occurrences.find((o) => o.paramName === 'DISTORT_BOOST' && o.rect?.y === 162);
      assert(!!boost, '/diag/layout: the Ideal Boost occurrence');
      assert(typeof boost!.oid === 'string' && boost!.how === 'col', '/diag/layout: the occurrence carries its oid and placement rule');
      assertEqual(boost!.served, true, '/diag/layout: Boost is a served param');
      assertEqual(boost!.scope, 'active', '/diag/layout: a placed own-family control is scope active');
      // the dump read is a background read: observe:false keeps the device-edit watch on the block the user has open
      const diagCalls = blockCalls.filter((c) => c.eid === AMP && c.opts?.geometry === true);
      assert(diagCalls.length > 0, '/diag/layout: the driver is read with geometry on');
      assertEqual(diagCalls[diagCalls.length - 1]!.opts?.observe, false, '/diag/layout: observe:false (never retarget the device-edit watch)');
      assert(dump.catalog.dials > 0 && dump.catalog.served >= dump.catalog.dials, '/diag/layout: the catalog counts');
      const diagRouted = await router.handle('GET', `/diag/layout/${AMP}`);
      assertEqual(diagRouted.status, 200, '/diag/layout with the dev hook: router 200');
      assertEqual(diagRouted.body as string, diag.payload, '/diag/layout: app ↔ router parity');
    } finally {
      if (savedHooks === undefined) delete process.env.FORGEFX_DEV_HOOKS;
      else process.env.FORGEFX_DEV_HOOKS = savedHooks;
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      await app.close();
    }
    console.log('  drivers/layout-geometry: ?geometry=1 passthrough on both surfaces; /diag/layout 403 without the dev hook, full occurrence dump with it');
  }

  // ---- Case 7: layoutFirmwareInfo — running / last-known / newest ---------------------------------
  {
    const running = await firmwareRegistry([12, 0]);
    assertEqual(JSON.stringify(running.registry.layoutFirmwareInfo()), JSON.stringify({ firmware: { major: 12, minor: 0 }, source: 'running' }), 'layoutFirmwareInfo: a read of this unit → running');
    assertEqual(JSON.stringify(running.registry.layoutFirmware()), JSON.stringify({ major: 12, minor: 0 }), 'layoutFirmware mirrors layoutFirmwareInfo.firmware');
    // a re-read the unit does not answer keeps the earlier read for the layouts (last-known), never flips to newest
    running.mock.reply = (req) => (isIdentifyBroadcast(req) ? [handshakeReply(FM3)] : []);
    assertEqual(await running.registry.refreshFirmware(), null, 'layoutFirmwareInfo: the silent re-read answers nothing');
    assertEqual(JSON.stringify(running.registry.layoutFirmwareInfo()), JSON.stringify({ firmware: { major: 12, minor: 0 }, source: 'last-known' }), 'layoutFirmwareInfo: after a silent re-read → last-known');
    // nothing was ever read from this unit: the newest layout applies
    const silent = await firmwareRegistry(null);
    assertEqual(JSON.stringify(silent.registry.layoutFirmwareInfo()), JSON.stringify({ firmware: null, source: 'newest' }), 'layoutFirmwareInfo: no read ever answered → newest');
    assertEqual(silent.registry.layoutFirmware(), null, 'layoutFirmwareInfo: newest means no firmware level');
    console.log('  drivers/layout-geometry: layoutFirmwareInfo — running → last-known (silent re-read) → newest (never read)');
  }

  // ---- Case 8: /diag carries the layout block (firmware source + codec/schema/resolver) -------------
  {
    const { app } = await buildTestApp(FM3, undefined, { firmware: [12, 0] });
    try {
      const diag = (await app.inject({ method: 'GET', url: '/diag' })).json() as {
        layout?: { firmware: { major: number; minor: number } | null; firmwareSource: string; codecVersion: string; geometrySchema: number; resolver: number };
      };
      assert(!!diag.layout, '/diag: the layout block');
      assertEqual(JSON.stringify(diag.layout!.firmware), JSON.stringify({ major: 12, minor: 0 }), '/diag: layout.firmware');
      assertEqual(diag.layout!.firmwareSource, 'running', '/diag: layout.firmwareSource');
      assertEqual(diag.layout!.codecVersion, CODEC_VERSION, '/diag: layout.codecVersion');
      assertEqual(diag.layout!.geometrySchema, 1, '/diag: layout.geometrySchema');
      assertEqual(diag.layout!.resolver, 1, '/diag: layout.resolver');
    } finally {
      await app.close();
    }
    console.log('  drivers/layout-geometry: /diag serves layout {firmware, firmwareSource, codecVersion, geometrySchema, resolver}');
  }

  // ---- Case 9: a connected firmware with no variant falls back to the newest level ----------------
  {
    // Synthetic family (the fallback is unreachable with the shipped data): its only page is gated >= 8.00,
    // so a 3.00 unit has no variant at all and the resolver must serve + digest the NEWEST level.
    const synthPage: EditorBlockLayout['variants'][number]['pages'][number] = {
      name: 'Basic',
      layoutName: 'LAYOUT_MIXER2',
      fw: { gtet: '8,00' },
      rows: [{ section: 'parameters', controls: [{
        label: 'Drive', paramName: 'DISTORT_DRIVE', paramId: pid('DISTORT', 'DISTORT_DRIVE'),
        widget: 'knob', rawWidget: 'knob', placement: { col: 0 },
      }] }],
    };
    const synthBlock: EditorBlockLayout = {
      editorName: 'Synthetic Amp', family: 'DISTORT', revision: '0123456789abcdef',
      variants: [{ name: 'Synthetic GTE 8', value: null, pages: [synthPage] }],
    };
    const synthLayouts: DeviceEditorLayouts = { DISTORT: synthBlock };
    const resolver = layoutFrom(synthLayouts, {}, { device: 'fm3', editorGeometry: FM3_EDITOR_GEOMETRY });
    const synthProfile: DeviceProfile = { ...profileForModel(FM3), editorLayouts: synthLayouts, editorGeometry: FM3_EDITOR_GEOMETRY, layoutFor: resolver };
    const synthRead = async (fw: { major: number; minor: number } | null): Promise<BlockParamsDTO> => {
      const values = new Array<number>(synthProfile.rangeSections.DISTORT!.stride!).fill(0);
      const { driver } = mockBlockDevice(synthProfile, { [AMP]: { values } }, { firmware: fw });
      return (await driver.blockParams(AMP, { geometry: true })) as BlockParamsDTO;
    };
    const direct = resolver('DISTORT', undefined, undefined, { major: 3, minor: 0 }, { geometry: true });
    assert(!!direct, 'fallback: the synthetic layout resolves');
    assertEqual(layoutResolvedFirmwareLevel(direct!), layoutFirmwareLevel(null), 'fallback: layoutFrom exposes the newest level it actually used');

    const fb3 = await synthRead({ major: 3, minor: 0 });
    const fb12 = await synthRead({ major: 12, minor: 0 });
    const none = await synthRead(null);
    assertEqual(fb3.layout!.selection!.firmwareSource, 'newest', 'fallback: a connected firmware without a variant reports firmwareSource newest');
    assertEqual(fb3.layout!.selection!.firmware, null, 'fallback: no connected firmware level is claimed');
    assertEqual(fb3.layout!.revision, none.layout!.revision, 'fallback: the revision digests the newest level, not the connected one');
    assertEqual(fb12.layout!.selection!.firmwareSource, 'running', 'no fallback: fw 12.00 has the variant → running');
    assertEqual(JSON.stringify(fb12.layout!.selection!.firmware), JSON.stringify({ major: 12, minor: 0 }), 'no fallback: the connected firmware is reported');
    assert(fb12.layout!.revision !== fb3.layout!.revision, 'fallback: the connected-level and newest-level revisions differ');
    console.log('  drivers/layout-geometry: fallback — fw 3.00 with no variant serves newest, revision = the newest-level digest');
  }

  // ---- Case 10: /diag/layout occurrence scope + served (cross-block / unbound / extra) -----------
  {
    const geo = { rect: { x: 0, y: 0, w: 83, h: 136 }, region: 'parameters' as const, how: 'col' as const, kind: 'knob' as const, compact: false };
    const crafted: DeviceLayout = {
      editorName: 'Synthetic', family: 'DISTORT', variantName: 'Synthetic', variantValue: null,
      pages: [{ name: 'Basic', id: 'synthetic:0:0-basic', rows: [{ section: 'parameters', controls: [
        { label: 'Own', paramName: 'DISTORT_DRIVE', paramId: 7, widget: 'knob', rawWidget: 'knob', oid: 'synth/p.0.0', geo },
        { label: 'Cross', paramName: 'X', paramId: 7, widget: 'knob', rawWidget: 'knob', oid: 'synth/p.0.1', crossBlock: { effect: 'ID_GLOBAL', family: 'GLOBAL', paramName: 'X', paramId: 7 }, geo },
        { label: 'Unbound', paramName: 'DISTORT_BASS', paramId: 7, widget: 'knob', rawWidget: 'knob', oid: 'synth/p.0.2', unbound: true, geo },
        { label: 'Extra', paramName: 'DISTORT_MID', paramId: 999, widget: 'knob', rawWidget: 'knob', oid: 'synth/p.0.3', geo },
      ] }] }],
    };
    const craftedBody: BlockParamsDTO = {
      block: 'Amp', slug: 'amp', page: 0,
      named: [{ id: 7, name: 'Drive', value: 0, norm: 0, min: 0, max: 10 }],
      enums: [], type: null, layout: crafted, paramScope: { inactive: [], extra: [999] },
    };
    const fake = {
      modelId: FM3, key: 'fm3', name: 'FM3', capabilities: DIAG_CAPS,
      blockParams: async () => craftedBody,
    } as unknown as DeviceDriver;
    const savedHooks = process.env.FORGEFX_DEV_HOOKS;
    const savedNodeEnv = process.env.NODE_ENV;
    const { app } = await buildTestApp(FM3, fake);
    try {
      process.env.FORGEFX_DEV_HOOKS = '1';
      delete process.env.NODE_ENV;
      const res = await app.inject({ method: 'GET', url: `/diag/layout/${AMP}` });
      assertEqual(res.statusCode, 200, 'diag scope: /diag/layout → 200');
      const dump = res.json() as { occurrences: { oid: string | null; owner: string | null; served: boolean; scope: string | null }[] };
      const byOid = new Map(dump.occurrences.map((o) => [o.oid, o]));
      const own = byOid.get('synth/p.0.0')!;
      const cross = byOid.get('synth/p.0.1')!;
      const unbound = byOid.get('synth/p.0.2')!;
      const extra = byOid.get('synth/p.0.3')!;
      assert(!!own && !!cross && !!unbound && !!extra, 'diag scope: every crafted occurrence is listed');
      assertEqual(own.served, true, 'diag scope: a placed own-family param is served');
      assertEqual(own.scope, 'active', 'diag scope: a placed own-family param is active');
      assertEqual(cross.owner, 'GLOBAL', 'diag scope: the cross-block owner is reported');
      assertEqual(cross.served, false, 'diag scope: a cross-block control is never served (pid coincidence ignored)');
      assertEqual(cross.scope, null, 'diag scope: a cross-block control has no own scope');
      assertEqual(unbound.served, false, 'diag scope: an unbound control is never served (pid coincidence ignored)');
      assertEqual(unbound.scope, null, 'diag scope: an unbound control has no own scope');
      assertEqual(extra.served, false, 'diag scope: a param outside the served catalog is not served');
      assertEqual(extra.scope, 'extra', 'diag scope: a param outside the served catalog is extra');
    } finally {
      if (savedHooks === undefined) delete process.env.FORGEFX_DEV_HOOKS;
      else process.env.FORGEFX_DEV_HOOKS = savedHooks;
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      await app.close();
    }
    console.log('  drivers/layout-geometry: /diag/layout scope — active / null (cross-block, unbound) / extra; served false for cross-block + unbound');
  }
}
