// Float-row selectors on gen-3 blocks (F-17).
//
// The codec reports a param that carries a device label list under unit 'enum'. A selector whose range row is a
// 0..1 FLOAT row therefore stopped being a knob (the knob rule needs a continuous unit) while the enum list only
// looked at enum-KIND rows: it listed nowhere and the block editor lost the control. enumParams() admits them by
// a STRUCTURAL rule (gen3.ts `isFloatRowSelector`): unit 'enum', a float row spanning exactly 0..1, exactly two
// device labels (OFF / ON), not a `*_BYPASS` flag, and a name that is a selector on at least one gen-3 device.
//
// The suite pins:
//   • the admission rule on a synthetic family (enum unit, a float row spanning exactly 0..1 with exactly 2
//     labels — the discrete write is only proven for a 0..1 toggle, so a 0..2 row is NOT admitted —, the
//     cross-device union guard, a missing label list, the bypass flag, one entry per wire paramId, type
//     exclusion, enum-kind rows untouched);
//   • per device (FM3 / FM9 / Axe-Fx III), against the pre-M3 enum rule restated independently here: the
//     enum list differs from it by exactly the rows F-17 adds (III: 13 global-mix + 5 kill-dry, FM9: 2
//     kill-dry, FM3: none), no enum is a knob, the numeric global-mix rows (no label list) are still knobs,
//     and a labelled float row with NO label list (CABINET_ZOOM) stays hidden;
//   • end to end through blockParams(): a float-row toggle is served as an enum with the device's OFF / ON
//     labels (never as a knob), reads raw 0 / 1 / 32766 as OFF and 32768 / 65534 as ON, writes the discrete
//     SET (sub 09 00, float32(ordinal)), and carries `admitted: 'floatRow'` only where F-17 added it (the
//     migration marker Axis needs to recognise an untouched pre-M3 Default board);
//     an enum-kind row keeps its ordinal-or-scaled read.
// Mocked transport, no hardware.
import { createGen3Driver, enumParams, knobParams } from '../../src/drivers/gen3.js';
import { cadenceFor } from '../../src/drivers/telemetryProfiles.js';
import { SLUG_FAMILY, profileForModel } from '../../src/devices.js';
import type { DeviceProfile } from '../../src/devices.js';
import { effectRoster } from 'forgefx-midi/devices/gen3';
import { createModernFractalCodec, packValue16 } from 'forgefx-midi/gen3/axe-fx-iii';
import { MockTransport, assert, assertEqual } from '../helpers/mock.js';
import { mockBlockDevice } from '../helpers/blockRead.js';

export const FLOAT_ROW_SELECTORS_CASE_COUNT = 8;

const AXE3 = 0x10;
const FM3 = 0x11;
const FM9 = 0x12;

/** The 13 III global-mix toggles the pre-M3 name class admitted (family -> one param name per wire id). */
const III_TOGGLES: Record<string, string> = {
  PEQ: 'PEQ_GLOBALMIX', REVERB: 'REVERB_GLOBALMIX', DELAY: 'DELAY_GLOBALMIX', MULTITAP: 'MULTITAP_GLOBALMIX',
  CHORUS: 'CHORUS_GLOBALMIX', FLANGER: 'FLANGER_GLOBALMIX', ROTARY: 'ROTARY_GLOBALMIX', PHASER: 'PHASER_GLOBALMIX',
  FORMANT: 'FORMANT_GLOBALMIX', PITCH: 'PITCH_GLOBALMIX', SYNTH: 'SYNTH_GLOBALMIX', VOCODER: 'VOCODER_GLOBALMIX',
  MEGATAP: 'MEGATAP_GLOBALMIX',
};
/** The rows F-17 ADDS on the Axe-Fx III: the kill-dry toggles over 0..1 float rows (family -> name). */
const III_NEW_KILLDRY: Record<string, string> = {
  DELAY: 'DELAY_KILLDRY', MEGATAP: 'MEGATAP_KILLDRY', MULTITAP: 'MULTITAP_KILLDRY', PITCH: 'PITCH_KILLDRY', REVERB: 'REVERB_KILLDRY',
};
/** The rows F-17 ADDS on the FM9 (none on the FM3: its DELAY_KILLDRY is an enum-kind row already). */
const FM9_NEW_KILLDRY: Record<string, string> = { DELAY: 'DELAY_KILLDRY', REVERB: 'REVERB_KILLDRY' };
/** Global-mix rows the III ships WITHOUT a label list: numeric 0..1 dials. They stay knobs. */
const III_NUMERIC_MIX = ['PLEX_GLOBALMIX', 'FDBKRET_GLOBALMIX', 'RINGMOD_GLOBALMIX', 'TENTAP_GLOBALMIX', 'RESONATOR_GLOBALMIX'];

const compactHex = (f: readonly number[]) => f.map((b) => b.toString(16).padStart(2, '0')).join('');
const enc14 = (v: number): [number, number] => [v & 0x7f, (v >> 7) & 0x7f];

function sysex(model: number, fn: number, payload: readonly number[]): number[] {
  const body = [0xf0, 0x00, 0x01, 0x74, model, fn, ...payload];
  let cs = 0;
  for (const b of body) cs ^= b;
  return [...body, cs & 0x7f, 0xf7];
}

function blockBulkFrames(model: number, effectId: number, values: readonly number[]): number[][] {
  const body: number[] = [0x00, 0x02];
  for (const v of values) body.push(...packValue16(v));
  return [
    sysex(model, 0x74, [...enc14(effectId), ...enc14(values.length), 0x07]),
    sysex(model, 0x75, body),
    sysex(model, 0x76, []),
  ];
}

const eidOf = (slug: string): number => {
  const e = effectRoster().find((x) => x.slug === slug);
  if (!e) throw new Error(`no roster entry for slug '${slug}'`);
  return e.page;
};

/** A driver on a mocked III whose block bulk read answers `values` (paramId -> raw) for the `slug` block. */
function driverWith(profile: DeviceProfile, slug: string, raw: Record<number, number>) {
  const eid = eidOf(slug);
  const family = SLUG_FAMILY[slug]!;
  const stride = profile.rangeSections[family]!.stride;
  const codec = createModernFractalCodec(profile.model);
  const values = new Array<number>(stride * 4).fill(0);
  for (const [pid, v] of Object.entries(raw)) values[Number(pid)] = v;
  const bulk = blockBulkFrames(profile.model, eid, values);
  const mock = new MockTransport('serial', 'mock-float-row-selectors');
  mock.isOpen = true;
  mock.reply = (req) => (compactHex(req) === compactHex(codec.buildBlockBulkReadPoll(eid)) ? bulk : []);
  const driver = createGen3Driver(profile, { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') });
  return { driver, mock, eid, codec };
}

type Rng = { kind: 'float' | 'enum'; displayMin: number; displayMax: number; typecode: number; step?: number };
const rng = (kind: 'float' | 'enum', lo = 0, hi = 1): Rng => ({ kind, displayMin: lo, displayMax: hi, typecode: 0 });

/** One family 'DELAY' of single-rule params, named with real DELAY symbols: the cross-device union guard
 *  reads the SHIPPED catalogs by (family, name), so a made-up family would admit nothing. Labels: every pid
 *  below carries a 2-entry OFF/ON list except 5 (none) and 6 (an enum-kind row). */
function synth(): DeviceProfile {
  return {
    model: AXE3, key: 'axe3', name: 'Axe3-float-row-test', rows: 6, cols: 14,
    defaultInstances: 1, instanceLimits: {},
    params: {
      DELAY: [
        { paramId: 0, name: 'DELAY_KILLDRY', unit: 'enum' }, // admissible: enum unit, float 0..1, 2 labels
        { paramId: 1, name: 'DELAY_FEED', unit: 'enum' }, // same shape, but no device ever makes it a selector
        { paramId: 2, name: 'DELAY_MIX', unit: 'percent' }, // a continuous unit: stays a knob
        { paramId: 3, name: 'DELAY_TYPE', unit: 'enum' }, // 0..2: not an exact 0..1 cover
        { paramId: 4, name: 'DELAY_BYPASS', unit: 'enum' }, // the bypass flag: excluded by name
        { paramId: 5, name: 'DELAY_TIMER', unit: 'enum' }, // no label list at all
        { paramId: 6, name: 'DELAY_TIME', unit: 'enum' }, // a plain enum-KIND row (unchanged rule)
        { paramId: 7, name: 'DELAY_LEVEL', unit: 'enum' }, // no range row
        { paramId: 0, name: 'DELAY_KILLDRY', unit: 'enum' }, // same wire id again: one entry only
      ],
    },
    ranges: {
      DELAY: {
        0: rng('float', 0, 1), 1: rng('float', 0, 1), 2: rng('float', 0, 1), 3: rng('float', 0, 2),
        4: rng('float', 0, 1), 5: rng('float', 0, 1), 6: rng('enum', 0, 3),
      },
    },
    rangeSections: {},
    rosterFor: () => [],
    enumLabelsFor: (family: string, paramId: number) => {
      if (family !== 'DELAY') return undefined;
      if (paramId === 5) return undefined; // no label list at all
      if (paramId === 3) return ['OFF', 'MID', 'ON']; // an exact cover of the 0..2 span: the span guard rejects it
      return ['OFF', 'ON'];
    },
    cabIrs: () => ({}),
    familyForEffectId: () => undefined,
    layoutFor: () => undefined,
  } as unknown as DeviceProfile;
}

/** The enum rule BEFORE float-row selectors existed, restated independently of the implementation: an
 *  enum-KIND range row with a usable span, minus the family type selector and the bypass flag. */
function legacyEnumNames(profile: DeviceProfile, family: string, typeId?: number): string[] {
  return (profile.params[family] ?? [])
    .filter((p) => {
      const range = profile.ranges[family]?.[p.paramId];
      if (range?.kind !== 'enum' || p.paramId === typeId) return false;
      if (range.displayMax <= range.displayMin) return false;
      return !/^bypass$/i.test(p.displayLabel ?? p.name);
    })
    .map((p) => p.name);
}

export async function runFloatRowSelectorsTests(): Promise<void> {
  // ---- Case 1: the admission rule on a synthetic family ----------------------------------------
  const prof = synth();
  assertEqual(
    enumParams(prof, 'DELAY', 6).map((p) => p.name).join(','),
    'DELAY_KILLDRY',
    'enum selection on the synthetic family (type id 6 excluded)',
  );
  assertEqual(
    enumParams(prof, 'DELAY').map((p) => p.name).join(','),
    'DELAY_KILLDRY,DELAY_TIME',
    'without a type id the enum-kind row is listed too',
  );
  // The float-row selector is not a knob; the continuous unit keeps its dial whatever its span.
  assertEqual(knobParams(prof, 'DELAY').map((p) => p.name).join(','), 'DELAY_MIX', 'a percent row stays a knob');
  // The write path (continuous:false -> float32(ordinal), sub 09 00) is only proven for 0..1: a wider row is
  // not admitted even when its label list covers the span.
  for (const name of ['DELAY_TYPE']) {
    assert(!enumParams(prof, 'DELAY').some((p) => p.name === name), `${name} (not exactly 0..1) is not admitted`);
  }
  // Each guard on its own: no label list, the bypass flag, and a name no device makes a selector.
  for (const [pid, why] of [[5, 'no label list'], [4, 'the bypass flag'], [1, 'not a selector on any gen-3 device']] as const) {
    const name = prof.params['DELAY']!.find((p) => p.paramId === pid && p.name !== 'DELAY_KILLDRY')!.name;
    assert(!enumParams(prof, 'DELAY').some((p) => p.name === name), `${name} stays out (${why})`);
  }
  assertEqual(
    prof.enumLabelsFor('DELAY', 3)!.length,
    prof.ranges['DELAY']![3]!.displayMax - prof.ranges['DELAY']![3]!.displayMin + 1,
    'the 0..2 row carries a label list that exactly covers its span (the 0..1 guard rejects it, not the cover)',
  );
  console.log('  drivers/float-row-selectors: admission rule (enum unit, float row exactly 0..1 with exactly 2 labels, union guard, bypass and label guards, one per wire id, type out, enum rows as before)');

  // ---- Cases 2-5: per device, against the shipped catalogs -------------------------------------
  const iii = profileForModel(AXE3);
  const fm3 = profileForModel(FM3);
  const fm9 = profileForModel(FM9);

  // ---- Case 2: each device lists exactly the pre-M3 list plus the rows F-17 adds (incl. the Zoom rows) ------
  const extraByDevice: Record<string, string[]> = {};
  for (const dev of [iii, fm3, fm9]) {
    const extra: string[] = [];
    for (const family of Object.keys(dev.params)) {
      const now = enumParams(dev, family).map((p) => p.name);
      const before = legacyEnumNames(dev, family);
      // The pre-M3 list stays whole and in order; only float-row selectors may be appended in between.
      let at = 0;
      for (const name of before) {
        const i = now.indexOf(name, at);
        assert(i >= 0, `${dev.key} ${family}.${name}: an enum listed before is still listed, in order`);
        at = i + 1;
      }
      for (const name of now) if (!before.includes(name)) extra.push(`${family}.${name}`);
      // No enum is a knob, and the two lists never share a wire id (a knob wins nothing here).
      const knobIds = new Set(knobParams(dev, family).map((p) => p.paramId));
      for (const p of enumParams(dev, family)) {
        assert(!knobIds.has(p.paramId), `${dev.key} ${family}.${p.name}: a param is a knob or an enum, never both`);
      }
    }
    extraByDevice[dev.key] = extra;
  }
  const expected = (m: Record<string, string>) => Object.entries(m).map(([f, n]) => `${f}.${n}`).sort().join(',');
  // META-68: the label-less Zoom row joins where the editor draws a toggle for it (FM3 + III); FM9's Zoom
  // has no layout control (an orphan row), so it stays hidden.
  assertEqual(
    [...extraByDevice['axe3']!].sort().join(','),
    [...Object.entries(III_TOGGLES).map(([f, n]) => `${f}.${n}`), ...Object.entries(III_NEW_KILLDRY).map(([f, n]) => `${f}.${n}`), 'CABINET.CABINET_ZOOM'].sort().join(','),
    'the III gains exactly the 13 global-mix toggles, its 5 kill-dry toggles and its Zoom row',
  );
  assertEqual(
    [...extraByDevice['fm9']!].sort().join(','),
    expected(FM9_NEW_KILLDRY),
    'FM9 gains exactly its 2 kill-dry toggles (its Zoom row has no layout control)',
  );
  assertEqual([...extraByDevice['fm3']!].sort().join(','), 'CABINET.CABINET_ZOOM', 'FM3 gains exactly its Zoom row (its kill-dry is an enum row)');
  // the second path never admits a bypass flag (a 0..1 float row with labels and a layout toggle)
  for (const dev of [iii, fm3, fm9]) {
    assert(!enumParams(dev, 'CABINET').some((p) => /_BYPASS$/.test(p.name)), `${dev.key}: a CABINET_BYPASS flag is never admitted`);
  }
  console.log(`  drivers/float-row-selectors: enum list vs the pre-M3 rule: axe3 +${extraByDevice['axe3']!.length} (13 global-mix + 5 kill-dry + Zoom), fm9 +${extraByDevice['fm9']!.length} (kill-dry), fm3 +${extraByDevice['fm3']!.length} (Zoom)`);
  // ---- Case 3: the numeric global-mix dials stay dials; the old duplicate does not double the toggle
  for (const name of III_NUMERIC_MIX) {
    const family = name.split('_')[0]!;
    assert(knobParams(iii, family).some((p) => p.name === name), `III ${name} (no label list, numeric 0..1) is still a knob`);
    assert(!enumParams(iii, family).some((p) => p.name === name), `III ${name} is not an enum`);
  }
  const flanger = enumParams(iii, 'FLANGER').filter((p) => /GLOBALMIX$/.test(p.name));
  assertEqual(flanger.length, 1, 'FLANGER_GLOBALMIX and FLANGER_OLD_GLOBALMIX share wire id 15: one control');
  assertEqual(flanger[0]!.name, 'FLANGER_GLOBALMIX', 'the first catalog row of a shared wire id wins');
  console.log('  drivers/float-row-selectors: numeric global-mix rows stay knobs; the shared FLANGER wire id lists once');

  // ---- Case 4: CABINET_ZOOM — admitted on the devices whose editor draws a toggle for it ----------------
  // The shipped catalogs carry NO label list for pid 40, so the M3 rule refused it. META-68 admits it when the
  // device's discrete overlay bounds the row at exactly ordinal 1 AND the block's own layout draws a toggle:
  // true on FM3 and III, false on FM9 (an orphan row with no layout control) — so only FM9 stays hidden.
  for (const dev of [fm3, fm9, iii]) {
    const zoom = dev.params['CABINET']?.find((q) => q.name === 'CABINET_ZOOM');
    assert(!!zoom, `${dev.key} still has CABINET_ZOOM in its catalog (the check is not vacuous)`);
    assertEqual(dev.enumLabelsFor('CABINET', zoom!.paramId), undefined, `${dev.key} CABINET_ZOOM has no device label list (the premise)`);
    assertEqual(dev.ranges['CABINET']![zoom!.paramId]!.kind, 'float', `${dev.key} CABINET_ZOOM is a 0..1 float row (the premise)`);
    assert(!knobParams(dev, 'CABINET').some((q) => q.name === 'CABINET_ZOOM'), `${dev.key} CABINET_ZOOM never becomes a knob`);
    if (dev.key === 'fm9') assert(!enumParams(dev, 'CABINET').some((q) => q.name === 'CABINET_ZOOM'), 'FM9 CABINET_ZOOM stays hidden (no layout control)');
    else assert(enumParams(dev, 'CABINET').some((q) => q.name === 'CABINET_ZOOM'), `${dev.key} CABINET_ZOOM is admitted (discrete ordinal 1 + a layout toggle)`);
  }
  const hidden: [DeviceProfile, string, string][] = [
    [iii, 'GLOBAL', 'GLOBAL_IRCAPTURE_PROCESS'], [iii, 'GLOBAL', 'GLOBAL_DISPLAY_OFFSET'],
  ];
  for (const [dev, family, name] of hidden) {
    const p = dev.params[family]?.find((q) => q.name === name);
    assert(!!p, `${dev.key} still has ${name} in its catalog (the check is not vacuous)`);
    assert(!enumParams(dev, family).some((q) => q.name === name), `${dev.key} ${name} stays out of the enum list`);
    assert(!knobParams(dev, family).some((q) => q.name === name), `${dev.key} ${name} stays out of the knobs`);
  }
  console.log('  drivers/float-row-selectors: CABINET_ZOOM admitted on FM3 + III (no labels, but ordinal 1 + a layout toggle), hidden on FM9; the III IR-processing/display-offset rows stay hidden');

  // ---- Case 5: end to end on the III, REVERB_GLOBALMIX: enum with OFF / ON, not a knob ----------
  const reverbToggle = iii.params['REVERB']!.find((p) => p.name === 'REVERB_GLOBALMIX')!;
  const pid = reverbToggle.paramId;
  // The row is a FLOAT row: the bulk value is always the normalized raw/65534, never an ordinal. So raw 1
  // (~0.0) is OFF, and the midpoint raw 32767 (exactly 0.5) rounds half-up to ON (Math.round); either side
  // of it (32766 / 32768) falls to OFF / ON.
  for (const [raw, want] of [[0, 0], [1, 0], [20000, 0], [32766, 0], [32767, 1], [32768, 1], [40000, 1], [65534, 1]] as const) {
    const { driver } = driverWith(iii, 'reverb', { [pid]: raw });
    const served = await driver.blockParams(eidOf('reverb'));
    const e = served.enums.find((x) => x.id === pid);
    assert(!!e, 'REVERB_GLOBALMIX is served in enums[]');
    assertEqual(e!.value, want, `REVERB_GLOBALMIX raw ${raw} reads as ordinal ${want}`);
    assertEqual(JSON.stringify(e!.options), JSON.stringify([{ value: 0, label: 'OFF' }, { value: 1, label: 'ON' }]), 'options carry the device OFF / ON labels');
    assert(!served.named.some((n) => n.id === pid), 'REVERB_GLOBALMIX is not served as a knob');
  }
  // F-17's new rows are served the same way on FM9 — and only they carry the migration marker.
  {
    const killDry = fm9.params['DELAY']!.find((p) => p.name === 'DELAY_KILLDRY')!;
    const { driver } = driverWith(fm9, 'delay', { [killDry.paramId]: 65534 });
    const served = await driver.blockParams(eidOf('delay'));
    const e = served.enums.find((x) => x.id === killDry.paramId);
    assert(!!e, 'FM9 DELAY_KILLDRY is served in enums[] (F-17)');
    assertEqual(e!.admitted, 'floatRow', 'DELAY_KILLDRY carries the F-17 migration marker');
    assertEqual(JSON.stringify(e!.options), JSON.stringify([{ value: 0, label: 'OFF' }, { value: 1, label: 'ON' }]), 'OFF / ON from the device labels');
    assert(!served.named.some((n) => n.id === killDry.paramId), 'DELAY_KILLDRY is not served as a knob');
  }
  {
    const { driver } = driverWith(iii, 'reverb', {});
    const served = await driver.blockParams(eidOf('reverb'));
    assertEqual(served.enums.find((x) => x.name === 'REVERB_GLOBALMIX')?.admitted, undefined, 'a pre-M3 float-row selector carries no marker');
  }
  // META-68: the label-less Zoom row is served as a toggle with synthesized OFF / ON, and the Cab Align
  // page keeps BOTH zoom graph slots (same key, different visibleIf) for the client to choose from.
  {
    const zoom = fm3.params['CABINET']!.find((p) => p.name === 'CABINET_ZOOM')!;
    const { driver } = driverWith(fm3, 'cab', {});
    const served = await driver.blockParams(eidOf('cab'));
    const e = served.enums.find((x) => x.id === zoom.paramId);
    assert(!!e, 'FM3 CABINET_ZOOM is served in enums[] (META-68)');
    assertEqual(e!.admitted, 'floatRow', 'the Zoom row carries the migration marker');
    assertEqual(JSON.stringify(e!.options), JSON.stringify([{ value: 0, label: 'OFF' }, { value: 1, label: 'ON' }]), 'OFF / ON are synthesized: the device ships no label list');
    assert(!served.named.some((n) => n.id === zoom.paramId), 'CABINET_ZOOM is not served as a knob');
    const all = (served.layout?.pages ?? []).flatMap((pg) => [...(pg.pageControls ?? []), ...pg.rows.flatMap((r) => r.controls)]);
    const zoomSlots = all.filter((c) => c.widget === 'graph' && c.visibleIf?.paramId === zoom.paramId);
    const states = new Set(zoomSlots.map((c) => JSON.stringify(c.visibleIf?.anyValue)));
    assertEqual(states.size, 2, `both zoom graph slots are served (states ${JSON.stringify([...states])})`);
    assert(zoomSlots.every((c) => c.size != null && c.size.w > 1), 'a zoom graph carries its widget size');
  }
  // An enum-KIND row (REVERB_LOWSLOPE, 0..1) keeps its ordinal-or-scaled read: raw 1 is the ordinal 1.
  const lowSlope = iii.params['REVERB']!.find((p) => p.name === 'REVERB_LOWSLOPE')!;
  assertEqual(iii.ranges['REVERB']![lowSlope.paramId]!.kind, 'enum', 'REVERB_LOWSLOPE is an enum-kind row (the check is not vacuous)');
  for (const [raw, want] of [[0, 0], [1, 1], [65534, 1]] as const) {
    const { driver } = driverWith(iii, 'reverb', { [lowSlope.paramId]: raw });
    const served = await driver.blockParams(eidOf('reverb'));
    assertEqual(served.enums.find((x) => x.id === lowSlope.paramId)!.value, want, `enum-kind REVERB_LOWSLOPE raw ${raw} reads as ordinal ${want} (unchanged)`);
  }
  {
    const { driver } = driverWith(iii, 'flanger', {});
    const served = await driver.blockParams(eidOf('flanger'));
    assertEqual(served.enums.filter((x) => x.id === 15 && /GLOBALMIX/i.test(x.name)).length, 1, 'the FLANGER toggle is served once');
  }
  console.log('  drivers/float-row-selectors: blockParams() serves REVERB_GLOBALMIX as an OFF/ON enum (float-row read: always raw/65534-scaled; enum-kind rows unchanged), not a knob');

  // ---- Case 6: the write is the discrete SET the codec builds for a labelled param ---------------
  {
    const { driver, mock, eid, codec } = driverWith(iii, 'reverb', {});
    mock.sent.length = 0;
    await driver.setParam(eid, pid, 1, false);
    assertEqual(mock.sent.length, 1, 'one frame written');
    const frame = mock.sent[0]!;
    assertEqual(compactHex(frame), compactHex(codec.buildSetParameter(eid, pid, 1)), 'the write is buildSetParameter(eid, pid, ordinal)');
    assertEqual(`${frame[6]!.toString(16).padStart(2, '0')}${frame[7]!.toString(16).padStart(2, '0')}`, '0900', 'discrete sub-action 09 00 (not the continuous 52 00)');
  }
  console.log('  drivers/float-row-selectors: the toggle writes as the discrete SET (sub 09 00, float32(ordinal))');

  // ---- Case 7: a selector that merely ends in TYPE is a selector, not the family's type -------------
  // The family type (the header's retype palette, left out of the enum list) is `<F>_MODEL` / `<F>_TYPE` by
  // exact name. A guess at "the first enum whose name ends in TYPE" took CABINET_PRETYPE (the cab's Preamp Type),
  // CONTROLLERS_LFO1TYPE, GLOBAL_CC_BYPASS_TYPE and PLEX_FILTERTYPE for it, so they dropped out of the lists.
  const LOOKALIKES: [string, string, number | string][] = [
    ['CABINET_PRETYPE', 'CABINET', eidOf('cab')], ['CONTROLLERS_LFO1TYPE', 'CONTROLLERS', 2],
    ['GLOBAL_CC_BYPASS_TYPE', 'GLOBAL', 1], ['PLEX_FILTERTYPE', 'PLEX', eidOf('plex')],
  ];
  for (const dev of [fm3, fm9, iii]) {
    for (const [name, family, eid] of LOOKALIKES) {
      const pid = dev.params[family]!.find((p) => p.name === name)!.paramId;
      assertEqual(dev.ranges[family]![pid]!.kind, 'enum', `${dev.key} ${name} is an enum row (the premise)`);
      const values = new Array<number>(Math.max(dev.rangeSections[family]?.stride ?? 0, 256) * 4).fill(0);
      const { driver } = mockBlockDevice(dev, { [Number(eid)]: { values, channel: 0 } });
      const served = await driver.blockParams(Number(eid));
      const e = served.enums.find((x) => x.id === pid);
      assert(!!e && e.options.length >= 2, `${dev.key} ${name} is served as a selector`);
      assertEqual(served.type, null, `${dev.key} ${family} has no type selector, so no type`);
    }
  }
  console.log('  drivers/float-row-selectors: CABINET_PRETYPE, CONTROLLERS_LFO1TYPE, GLOBAL_CC_BYPASS_TYPE and PLEX_FILTERTYPE are served as selectors (FM3, FM9, III), no family type on them');

  // A retype writes the family's type selector and nothing else: the cab has none, so a retype is refused and
  // nothing goes out (it used to write the preamp type); a delay writes its model.
  {
    const cab = mockBlockDevice(fm3, {});
    assertEqual(JSON.stringify(await cab.driver.setType(eidOf('cab'), 1)), JSON.stringify({ ok: false }), 'setType on the cab is refused');
    assertEqual(cab.mock.sent.length, 0, 'and writes nothing');
    const delay = mockBlockDevice(fm3, {});
    assertEqual((await delay.driver.setType(eidOf('delay'), 4)).ok, true, 'setType on a delay writes its model');
    assertEqual(delay.mock.sent.length, 1, 'one frame');
    const modelPid = fm3.params['DELAY']!.find((p) => p.name === 'DELAY_MODEL')!.paramId;
    assertEqual(compactHex(delay.mock.sent[0]!), compactHex(createModernFractalCodec(FM3).buildSetParameter(eidOf('delay'), modelPid, 4)), 'the frame sets DELAY_MODEL');
  }
  console.log('  drivers/float-row-selectors: setType is refused on the cab (nothing written) and writes DELAY_MODEL on a delay');
}
