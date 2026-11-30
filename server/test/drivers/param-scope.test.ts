// Additive `paramScope` on the classic block-params response (WP8): the served params the block's CURRENT
// type/variant does not show. Mocked transport, NO hardware — same idiom as block-visuals.test.ts.
//
// The suite pins:
//   • FM3 PITCH type 9 (Advanced Whammy): the whole family catalog is served but only the 'Whammy' page is
//     active — every other served, off-page, non-blockState param is inactive and none is catalog-only;
//   • FM3 AMP model 0: the internal symbols no page shows (DISTORT_WSLPF, DISTORT_GRIDHARDNESS) are `extra`,
//     the two lists are disjoint and neither repeats a page or blockState id;
//   • the variant selectors re-fetch on DELAY_TYPE / MULTITAP_BASETYPE / PLEX_BASETYPE, and the selector id
//     is in neither list;
//   • PEQ / DISTORT (single/unconditional variants) carry no variantSelector, and neither does PITCH (its
//     only selector is the block TYPE);
//   • a read that never settled the variant (short body / unknown channel) serves no paramScope;
//   • the pure paramScopeFor rules: name-known → inactive, unknown → extra, exempt out, a `_BTN_` control
//     activates its base param, `unbound` activates nothing;
//   • the HTTP route passes `paramScope` through, and a virtual screen (GLOBAL) has none.
import { createModernFractalCodec } from 'forgefx-midi/gen3/axe-fx-iii';
import { blockStateParams, layoutParamIds } from 'forgefx-midi/devices/gen3';
import { paramScopeFor } from '../../src/drivers/gen3.js';
import { SLUG_FAMILY, profileForModel, type DeviceLayout, type DeviceLayoutControl } from '../../src/devices.js';
import type { BlockParamsDTO, ParamScopeDTO } from '../../src/drivers/types.js';
import { buildTestApp } from '../helpers/api.js';
import { blockBulkFrames, compactHex, eidOfSlug, enc14, mockBlockDevice, sysex } from '../helpers/blockRead.js';
import { assert, assertEqual } from '../helpers/mock.js';

export const PARAM_SCOPE_CASE_COUNT = 7;

const FM3 = 0x11;

const pid = (family: string, name: string): number => {
  const p = profileForModel(FM3).params[family]?.find((x) => x.name === name);
  if (!p) throw new Error(`FM3: no ${family}.${name}`);
  return p.paramId;
};

/** blockParams() of one block on a mocked FM3 unit: `raw` = paramId → wire value (channel A), rest 0. */
async function readBlock(slug: string, raw: Record<number, number> = {}): Promise<BlockParamsDTO> {
  const prof = profileForModel(FM3);
  const family = SLUG_FAMILY[slug]!;
  const eid = eidOfSlug(slug);
  const stride = prof.rangeSections[family]!.stride!;
  const values = new Array<number>(stride).fill(0);
  for (const [p, v] of Object.entries(raw)) values[Number(p)] = v;
  const { driver } = mockBlockDevice(prof, { [eid]: { values } });
  return driver.blockParams(eid) as Promise<BlockParamsDTO>;
}

/** The ids its response tags as block state (Scene Ignore / Bypass Mode). */
function blockStateIds(r: BlockParamsDTO): Set<number> {
  const out = new Set<number>();
  if (r.blockState?.sceneIgnore) out.add(r.blockState.sceneIgnore.paramId);
  if (r.blockState?.bypassMode) out.add(r.blockState.bypassMode.paramId);
  return out;
}

/** The ids this response serves (dials + selectors). */
const servedIds = (r: BlockParamsDTO): number[] => [...r.named.map((n) => n.id), ...r.enums.map((e) => e.id)];

// ── the pure helper's building blocks ──
const control = (paramName: string | null, paramId: number | null, extra: Partial<DeviceLayoutControl> = {}): DeviceLayoutControl =>
  ({ label: '', paramName, paramId, widget: 'knob', rawWidget: 'knob', ...extra });

const layoutWith = (controls: DeviceLayoutControl[], pageControls: DeviceLayoutControl[] = []): DeviceLayout =>
  ({
    editorName: 'Test', family: 'TEST', variantName: 'V', variantValue: null,
    pages: [{ name: 'P', rows: [{ section: 'parameters', controls }], ...(pageControls.length ? { pageControls } : {}) }]
  });

export async function runParamScopeTests(): Promise<void> {
  const prof = profileForModel(FM3);

  // ---- Case 1: FM3 PITCH type 9 (Advanced Whammy) — only 'Whammy' is active ------------------------
  {
    const typePid = pid('PITCH', 'PITCH_TYPE');
    const r = await readBlock('pitch', { [typePid]: 9 });
    assertEqual(r.layout?.variantName, 'Advanced Whammy', 'FM3 PITCH type 9 picks Advanced Whammy');
    assert(!!r.paramScope, 'FM3 PITCH type 9 serves paramScope');
    assertEqual(r.paramScope!.extra.join(','), '', 'FM3 PITCH type 9: every served param is known to the family layouts (no catalog-only)');
    assert(r.paramScope!.inactive.includes(pid('PITCH', 'PITCH_DETUNE1')), 'FM3 PITCH type 9: PITCH_DETUNE1 (another type\'s page) is inactive');
    const pageIds = layoutParamIds(r.layout!.pages);
    const state = blockStateIds(r);
    for (const id of r.paramScope!.inactive) {
      assert(!pageIds.has(id), `FM3 PITCH type 9: inactive ${id} is not a control of the served 'Whammy' page`);
      assert(!state.has(id), `FM3 PITCH type 9: inactive ${id} is not a blockState param`);
    }
    for (const id of servedIds(r)) {
      if (pageIds.has(id) || state.has(id)) continue;
      assert(r.paramScope!.inactive.includes(id), `FM3 PITCH type 9: served off-page ${id} is inactive`);
    }
    console.log('  drivers/param-scope: FM3 PITCH Advanced Whammy — only the Whammy page active, rest inactive, no catalog-only');
  }

  // ---- Case 2: FM3 AMP model 0 — internal symbols are catalog-only (`extra`) -----------------------
  {
    const typePid = pid('DISTORT', 'DISTORT_TYPE');
    const r = await readBlock('amp', { [typePid]: 0 });
    assert(!!r.paramScope, 'FM3 AMP model 0 serves paramScope');
    const scope = r.paramScope!;
    assert(scope.extra.includes(pid('DISTORT', 'DISTORT_WSLPF')), 'FM3 AMP model 0: DISTORT_WSLPF is extra');
    assert(scope.extra.includes(pid('DISTORT', 'DISTORT_GRIDHARDNESS')), 'FM3 AMP model 0: DISTORT_GRIDHARDNESS is extra');
    const extra = new Set(scope.extra);
    assertEqual(scope.inactive.filter((id) => extra.has(id)).length, 0, 'FM3 AMP model 0: inactive and extra are disjoint');
    const pageIds = layoutParamIds(r.layout!.pages);
    const state = blockStateIds(r);
    for (const id of [...scope.inactive, ...scope.extra]) {
      assert(!pageIds.has(id), `FM3 AMP model 0: scoped ${id} is not a page id`);
      assert(!state.has(id), `FM3 AMP model 0: scoped ${id} is not a blockState id`);
    }
    console.log('  drivers/param-scope: FM3 AMP model 0 — internal symbols extra, lists disjoint, no page/blockState ids');
  }

  // ---- Case 3: the variant selectors (DELAY / MULTITAP / PLEX) -------------------------------------
  {
    const table = [
      ['delay', 'DELAY', 'DELAY_TYPE'],
      ['multitap', 'MULTITAP', 'MULTITAP_BASETYPE'],
      ['plex', 'PLEX', 'PLEX_BASETYPE']
    ] as const;
    for (const [slug, family, name] of table) {
      const r = await readBlock(slug);
      const vs = r.layout?.variantSelector;
      assert(!!vs, `FM3 ${slug}: variantSelector served`);
      assertEqual(vs!.paramName, name, `FM3 ${slug}: variantSelector.paramName`);
      assertEqual(vs!.paramId, pid(family, name), `FM3 ${slug}: variantSelector.paramId`);
      assert(!!r.paramScope, `FM3 ${slug}: paramScope served`);
      assert(!r.paramScope!.inactive.includes(vs!.paramId), `FM3 ${slug}: the selector is not inactive`);
      assert(!r.paramScope!.extra.includes(vs!.paramId), `FM3 ${slug}: the selector is not extra`);
    }
    console.log('  drivers/param-scope: DELAY_TYPE / MULTITAP_BASETYPE / PLEX_BASETYPE selectors, exempt from the scope');
  }

  // ---- Case 4: no variantSelector where the family has none ---------------------------------------
  {
    for (const slug of ['peq', 'amp', 'pitch'] as const) {
      const r = await readBlock(slug);
      assert(!!r.layout, `FM3 ${slug}: layout served`);
      assertEqual(r.layout!.variantSelector, undefined, `FM3 ${slug}: no variantSelector`);
    }
    console.log('  drivers/param-scope: PEQ / DISTORT (single / unconditional variants) and PITCH (type only) carry no variantSelector');
  }

  // ---- Case 5: the pure paramScopeFor rules -------------------------------------------------------
  {
    const served = [{ name: 'A', paramId: 1 }, { name: 'B', paramId: 2 }, { name: 'C', paramId: 3 }];
    const pageA = layoutWith([control('A', 1)]);
    assertEqual(
      JSON.stringify(paramScopeFor(pageA, 'TEST', served, new Set(['A', 'B']), new Set())),
      JSON.stringify({ inactive: [2], extra: [3] }),
      'paramScopeFor: a known off-page name is inactive, an unknown one extra'
    );
    assertEqual(
      JSON.stringify(paramScopeFor(pageA, 'TEST', served, new Set(['A', 'B']), new Set([3]))),
      JSON.stringify({ inactive: [2], extra: [] }),
      'paramScopeFor: an exempt id is in neither list'
    );
    const button = layoutWith([control('CABINET_BTN_MUTE1', 0xff01)]);
    assertEqual(
      JSON.stringify(paramScopeFor(button, 'CABINET', [{ name: 'CABINET_MUTE1', paramId: 1 }], new Set(['CABINET_MUTE1']), new Set())),
      JSON.stringify({ inactive: [], extra: [] }),
      'paramScopeFor: a _BTN_ control activates its base param'
    );
    const unbound = layoutWith([control('A', 1, { unbound: true })]);
    assertEqual(
      JSON.stringify(paramScopeFor(unbound, 'TEST', [{ name: 'A', paramId: 1 }], new Set(), new Set())),
      JSON.stringify({ inactive: [], extra: [1] }),
      'paramScopeFor: an unbound control activates nothing'
    );
    console.log('  drivers/param-scope: pure rules — inactive/extra, exempt, _BTN_ base param, unbound ignored');
  }

  // ---- Case 6: the HTTP route passes paramScope through; a virtual screen has none ----------------
  {
    const { app, mock } = await buildTestApp(FM3);
    try {
      const codec = createModernFractalCodec(FM3);
      const statusHex = compactHex(codec.buildStatusDump());
      const pitchEid = eidOfSlug('pitch');
      const pitchValues = new Array<number>(prof.rangeSections.PITCH!.stride!).fill(0);
      pitchValues[pid('PITCH', 'PITCH_TYPE')] = 9;
      const globalValues = new Array<number>(prof.rangeSections.GLOBAL!.stride!).fill(0);
      const polls = new Map<string, number[][]>([
        [compactHex(codec.buildBlockBulkReadPoll(pitchEid)), blockBulkFrames(FM3, pitchEid, pitchValues)],
        [compactHex(codec.buildBlockBulkReadPoll(1)), blockBulkFrames(FM3, 1, globalValues)]
      ]);
      mock.reply = (req) => {
        const h = compactHex(req);
        if (h === statusHex) return [sysex(FM3, 0x13, [...enc14(pitchEid), 0, ...enc14(1), 0])];
        return polls.get(h) ?? [];
      };
      const pitch = await app.inject({ method: 'GET', url: `/preset/blocks/${pitchEid}/params` });
      assertEqual(pitch.statusCode, 200, 'GET pitch params');
      const pitchBody = pitch.json() as BlockParamsDTO & { paramScope?: ParamScopeDTO };
      assert(!!pitchBody.paramScope, 'the route passes paramScope through');
      assert(pitchBody.paramScope!.inactive.includes(pid('PITCH', 'PITCH_DETUNE1')), 'the route body carries the PITCH scope');
      const global = await app.inject({ method: 'GET', url: '/preset/blocks/1/params' });
      assertEqual(global.statusCode, 200, 'GET the GLOBAL (virtual) block params');
      const globalBody = global.json() as BlockParamsDTO & { paramScope?: ParamScopeDTO };
      assert(!!globalBody.layout, 'the virtual screen still serves its layout');
      assertEqual(globalBody.paramScope, undefined, 'a virtual screen has no paramScope');
    } finally {
      await app.close();
    }
    console.log('  drivers/param-scope: HTTP route passthrough, virtual screen (GLOBAL) keeps the whole catalog');
  }

  // ---- Case 7: a read that never settled the variant serves no paramScope --------------------------
  {
    const pitchEid = eidOfSlug('pitch');
    const typePid = pid('PITCH', 'PITCH_TYPE');
    // (a) short body: `read.values` is truthy but the PITCH_TYPE slot lies outside it → variant guess
    const short = mockBlockDevice(prof, { [pitchEid]: { values: [], advertised: 0 } });
    const guessed = (await short.driver.blockParams(pitchEid)) as BlockParamsDTO;
    assert(!!guessed.layout, 'FM3 PITCH short body: a layout is still served');
    assertEqual(guessed.layout!.variantName, 'Dual Detune', 'FM3 PITCH short body: the variant is a guess (PITCH_TYPE was never read)');
    assert(guessed.named.length > 0, 'FM3 PITCH short body: the response still carries values');
    assert(!guessed.blockState.readError, 'FM3 PITCH short body: not a read error');
    assertEqual(guessed.paramScope, undefined, 'FM3 PITCH short body: no paramScope — the variant was never settled');
    // (b) unknown channel: a full body, but the status dump never named the block's active channel
    const values = new Array<number>(prof.rangeSections.PITCH!.stride!).fill(0);
    values[typePid] = 9;
    const noChannel = mockBlockDevice(prof, { [pitchEid]: { values, channel: null } });
    const unscoped = (await noChannel.driver.blockParams(pitchEid)) as BlockParamsDTO;
    assert(!!unscoped.layout, 'FM3 PITCH unknown channel: a layout is still served');
    assertEqual(unscoped.paramScope, undefined, 'FM3 PITCH unknown channel: no paramScope — the channel was never known');
    console.log('  drivers/param-scope: a short body or an unknown channel never settles the variant, so no paramScope');
  }
}
