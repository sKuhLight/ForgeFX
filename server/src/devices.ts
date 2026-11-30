// Per-device profile: everything that differs between gen-3 units (model byte, grid size, param
// catalog, ranges, rosters, enum labels). The gen-3 effect codec itself is shared — only the data
// changes — so the device client picks a profile by the detected model and is otherwise generic.
import { familyAssignmentSuspects, isSyntheticFamilyKey } from 'forgefx-midi/cache';
import type { BlockMapEntry, BuiltCache, DerivedSection, RangeDef as CodecRangeDef } from 'forgefx-midi/cache';
import {
  FM3_RANGES,
  FM3_PARAMS_BY_FAMILY,
  FM3_ROSTERS,
  FM3_ENUM_OVERRIDES,
  FM3_CAB_IRS,
  FM3_FAMILY_BY_EFFECT_ID,
  FM3_LAYOUTS,
  type Fm3TypeModel,
  FM3_FC_EFFECT_ID,
  FM3_FC_SWITCHES,
  FM3_FC_VIEWS,
  FM3_FC_LAYOUTS as FM3_FC_LAYOUT_COUNT,
  FM3_FC_CONFIGS_PER_LAYOUT,
  FM3_FC_LABEL_LEN,
  FM3_FC_PARAMS_WIDTH,
  FM3_FC_FIELDS,
  FM3_FC_CATEGORIES,
  FM3_FC_COLORS,
  FM3_FC_LABEL_MODES,
  FM3_FC_FUNCTIONS,
  FM3_FC_CHANNELS,
  FM3_MOD_EFFECT_ID,
  FM3_MOD_SLOT_COUNT,
  FM3_MOD_SOURCES,
  FM3_MOD_FIELDS,
  FM3_MONITOR_PARAMS,
  FM3_RANGE_SECTIONS,
  FM3_CATALOG_BASELINE,
} from 'forgefx-midi/gen3/fm3';
import {
  FM9_RANGES, FM9_PARAMS_BY_FAMILY, FM9_ENUM_OVERRIDES, FM9_FAMILY_BY_EFFECT_ID, FM9_LAYOUTS,
  FM9_MONITOR_PARAMS,
  FM9_FC_EFFECT_ID, FM9_FC_CONFIGS, FM9_FC_PARAMS_WIDTH, FM9_FC_FIELDS, FM9_FC_CATEGORIES, FM9_FC_LABEL_MODES,
  FM9_FC_LAYOUTS, FM9_FC_CONFIGS_PER_LAYOUT, FM9_FC_SWITCH_SLOTS_PER_LAYOUT,
  FM9_MOD_EFFECT_ID, FM9_MOD_SLOT_COUNT, FM9_MOD_FIELDS,
  FM9_CAB_IRS,
  FM9_RANGE_SECTIONS,
  FM9_CATALOG_BASELINE,
} from 'forgefx-midi/gen3/fm9';
import {
  PARAMS_BY_FAMILY as AXE3_PARAMS, resolveEnumValues as axe3Enum, GEN3_READ_ROSTERS, AXE3_LAYOUTS,
  AXE3_ENUM_OVERRIDES, AXE3_RANGES as AXE3_DEVICE_RANGES, AXE3_CAB_IRS,
  AXE3_MONITOR_PARAMS,
  AXE3_FC_EFFECT_ID, AXE3_FC_CONFIGS, AXE3_FC_PARAMS_WIDTH, AXE3_FC_FIELDS,
  AXE3_MOD_EFFECT_ID, AXE3_MOD_SLOT_COUNT, AXE3_MOD_FIELDS, AXE3_MOD_SOURCES_STATUS,
  AXE3_RANGE_SECTIONS,
  AXE3_CATALOG_BASELINE,
  AXE3_CATALOG_SECTIONS,
  AXE3_FAMILY_BY_EFFECT_ID,
  axe3EffectIdEntry,
} from 'forgefx-midi/gen3/axe-fx-iii';
import type {
  DeviceEditorLayouts, EditorBlockLayout, EditorLayoutVariant, EditorLayoutPage,
  EditorLayoutRow, EditorLayoutControl, EditorFwRange, EditorWidgetKind, EditorDeviceGeometry,
} from 'forgefx-midi/gen3/fm3';
import {
  stampGraphKeys, // pure, device-agnostic (visuals.ts re-export)
  FM3_EDITOR_GEOMETRY,
  EDITOR_GEOMETRY_SCHEMA,
  EDITOR_GEOMETRY_RESOLVER,
  layoutDigest,
  resolvePageGeometry,
} from 'forgefx-midi/gen3/fm3';
import { FM9_EDITOR_GEOMETRY } from 'forgefx-midi/gen3/fm9';
import { AXE3_EDITOR_GEOMETRY } from 'forgefx-midi/gen3/axe-fx-iii';
import { VERSION as CODEC_VERSION } from 'forgefx-midi';
import { AM4_LAYOUTS } from 'forgefx-midi/am4';
import { devHookValue, processEnv } from './devHooks.js';

/** One served layout control: the codec's control, plus the binding step BOTH routes apply (F-16):
 *  - `boundParamId`: the served param a button control presses (`CABINET_BTN_MUTE1` → `CABINET_MUTE1`); the
 *    button's own `paramId` stays the editor's pseudo id.
 *  - `movedFrom`: the control's catalog name sits at another pid on the connected device (it followed its row);
 *    `paramId` is that pid, `movedFrom` the catalog pid.
 *  - `unbound`: the device no longer serves the control's param (dropped, or its name could not follow a shifted
 *    row); `paramId` stays the catalog pid, which may now hold another param, so the control must not write. */
export type DeviceLayoutControl = EditorLayoutControl & { boundParamId?: number; movedFrom?: number; unbound?: true };
/** One served layout row (the codec's row over served controls). */
export type DeviceLayoutRow = Omit<EditorLayoutRow, 'controls'> & { controls: DeviceLayoutControl[] };
/** One served layout page (the codec's page over served rows). */
export type DeviceLayoutPage = Omit<EditorLayoutPage, 'rows'> & { rows: DeviceLayoutRow[] };

// Editor-authentic UI layout (v2 schema — see forgefx-midi src/editorLayouts.ts). The wire `layout`
// on /preset/blocks/:eid/params carries ONE resolved block-type/firmware variant of a block's editor
// layout: the block's editorName + family, plus which variant was chosen, plus ALL of that variant's
// pages (tabs → rows → controls) passed through VERBATIM from the codec's *_LAYOUTS (widget / rawWidget /
// placement / crossBlock / per-control fw preserved). No unioning across variants; the client renders
// exactly the pages the editor would show for the current block type. A page's controls come in two places:
// its `rows`, and (optional, absent when there are none) `pageControls`: the controls the editor places
// directly on the page, e.g. the Synth's tracking mode. Both get the same per-control treatment.
export type DeviceLayout = {
  editorName: string;
  family: string;
  /** Chosen variant display name (e.g. 'Analog', '10 Band', 'Amp GTE 28.09'). */
  variantName: string;
  /** Chosen variant's block-type selector value(s), comma-joined as in the editor XML, or null for an
   *  unconditional / firmware-only-versioned variant (e.g. the Amp block). */
  variantValue: string | null;
  /** Firmware gate of the chosen variant, when present. */
  fw?: EditorLayoutVariant['fw'];
  /** True when the chosen variant is the firmware-current pinned one (amp DISTORT block). */
  pinned?: boolean;
  /** All pages of the chosen variant ONLY (editor display order); rows → controls verbatim from the codec. */
  pages: DeviceLayoutPage[];
  /** The param that picks the layout variant when a family has more than one keyed variant (e.g. DELAY_TYPE,
   *  MULTITAP_BASETYPE): a client re-fetches the block params when its value changes. Absent when the family has
   *  a single variant or only unconditional (value-less) ones. */
  variantSelector?: { paramName: string; paramId: number };
  /** WP10 provenance of the resolved source geometry. Served only when the request asks for geometry
   *  (`?geometry=1`) AND the device has editor geometry (capability `layoutGeometry`). */
  source?: DeviceLayoutSource;
  /** WP10 content-derived identity of the served selection (family + variant + the served page ids), plus the
   *  firmware the layout was resolved on and the selector ordinals that picked it. Geometry requests only. */
  selection?: {
    id: string;
    firmware: { major: number; minor: number } | null;
    firmwareSource: 'running' | 'last-known' | 'newest';
    variantName: string;
    variantValue: string | null;
    selectors: Record<string, number | null>;
  };
  /** WP10 compile-relevant served revision (T7): a digest of the family revision, the geometry schema + resolver
   *  versions, `selection.id`, the firmware level and the binding signature. Geometry requests only. */
  revision?: string;
};

/** Where a served layout's source geometry came from (see `DeviceLayout.source`). */
export type DeviceLayoutSource = {
  device: 'fm3' | 'fm9' | 'axe-fx-iii' | 'am4';
  editor: string;
  editorVersion: string | null;
  schema: number;
  /** The codec's per-family layout digest. */
  revision: string;
  codecVersion: string;
};
// ── development hook: hide one catalog family ─────────────────────────────────────────────────────────────────────
/** Name of the leave-one-out development hook's environment variable. */
export const HIDE_FAMILY_ENV = 'FORGEFX_DEFS_HIDE_FAMILY';
/** The last active hook value seen (re-checked and re-announced only when it changes). */
let hideState: { raw: string; family: string | null } | undefined;

/**
 * Development hook, off by default: `FORGEFX_DEFS_HIDE_FAMILY=<FAMILY>` (a catalog family symbol, upper case) hides that
 * family from the bundled catalog for the session, so a block of it is served the way a block a newer firmware added
 * is (unknown block → block map → probe): it leaves the static effect-id table (`familyForEffectId`, the codec slug
 * resolution of the gen-3 driver), the static roster (walk bounds and hints, `staticFamilyForEffectId`), the
 * derivation catalog (voter params and seeds, `familyFirstEid`, instance counts, rosters, reference rows and the
 * section inventory — so its editor-cache section stays `section:<tag>`), see profileCatalog.ts. The bundled display
 * tables (params, ranges, labels) are left alone. Read through a guarded process access (M2's diagnostic-hook
 * pattern): a browser runtime has none and never hides anything. Like every development hook it needs the explicit
 * opt-in `FORGEFX_DEV_HOOKS=1` and is ignored when `NODE_ENV=production` (devHooks.ts `devHookValue`, which announces
 * an ignored value). One warning line per distinct active value. A malformed value (not an upper-case symbol) is
 * ignored.
 */
export function hiddenFamily(): string | null {
  const raw = devHookValue(processEnv(), HIDE_FAMILY_ENV)?.trim();
  if (!raw) return null;
  if (hideState?.raw === raw) return hideState.family;
  let family: string | null = null;
  if (!/^[A-Z][A-Z0-9_]*$/.test(raw)) console.warn(`[forgefx] ${HIDE_FAMILY_ENV}: ignored malformed value ${JSON.stringify(raw)} (expected a catalog family symbol, e.g. RESONATOR)`);
  else {
    family = raw;
    console.warn(`[forgefx] ${HIDE_FAMILY_ENV}: the ${raw} family is hidden from the bundled catalog for this session (development hook)`);
  }
  hideState = { raw, family };
  return family;
}

/** `family` unless it is the hidden one (`hiddenFamily`). */
export const unlessHidden = (family: string | undefined): string | undefined =>
  family !== undefined && family === hiddenFamily() ? undefined : family;

// gen-3 shared virtual-effect effectIds (capture-confirmed on FM3; the III's effect-id table carries them too).
// Audio-block eids resolve via the codec (slugForEffectId).
const VIRTUAL_EID_FAMILY: Record<number, string> = { 1: 'GLOBAL', 2: 'CONTROLLERS', 3: 'MOD', 190: 'MIDIBLOCK', 199: 'FC' };
const eidFamily = (map?: Record<number, string>) => (eid: number): string | undefined => unlessHidden(map?.[eid] ?? VIRTUAL_EID_FAMILY[eid]);

/** The catalog section tag of `family` in an inventory (its first tag), null when it has none. */
const inventoryTag = (inventory: ReadonlyArray<{ tag: number; family: string | null }>, family: string): number | null =>
  inventory.find((s) => s.family === family)?.tag ?? null;

/** The Axe-Fx III block-map entry of an effect id a family reserves that the III effect-id table names from the roster
 *  only (`confidence: 'roster'`, FORGEFX-45: IR Capture 36, Vocoder 134-137, Crossover 142-145, Tone Match 170-173,
 *  RTA 174-177, IR Player 195-198 — every reserved instance slot, as the static roster maps them): the family is known,
 *  no device read has bound it, so it is served read-only (drivers/blockMapState.ts). `sectionTag` is the family's tag
 *  in the III section inventory (a hint, null for IR Capture). Undefined for any other id and for the hidden family. */
function axe3RosterEntry(eid: number): BlockMapEntry | undefined {
  const hit = axe3EffectIdEntry(eid);
  if (!hit || hit.entry.confidence !== 'roster' || unlessHidden(hit.entry.family) === undefined) return undefined;
  return {
    eid, key: hit.entry.family, sectionTag: inventoryTag(AXE3_CATALOG_SECTIONS, hit.entry.family),
    confidence: 'roster', evidence: ['roster'], channels: null
  };
}

// Parse a variant/page selector `value` ("10,11,12") into the numeric block-type values it activates.
// Blank segments are dropped, so an EMPTY value ("") parses to NO values rather than to [0]: the editor
// writes a blank value on a group's catch-all page (the default for every type its explicit siblings
// don't name), and `Number('')` is 0 — without the blank filter that default reads as "type 0 only",
// which both hides it from every other type and duplicates the type-0 page (see filterPagesBySelector).
const parseSelectorValues = (value: string | null | undefined): number[] =>
  value == null
    ? []
    : value.split(',').map((s) => s.trim()).filter((s) => s !== '').map(Number).filter((n) => Number.isFinite(n));

// Pick the block-type / firmware variant that matches the block's CURRENT state, on the firmware level `fw`
// (see layoutFirmwareLevel; the newest firmware when the connected one is not known):
//   0. only variants that exist on that firmware take part: the variant's own gate holds, and so does the gate of
//      at least one of its pages. A variant whose pages are all gated away is a legacy one even when the variant
//      itself carries no gate (the shipped layouts have none since the codec folds an editor catch-all page into
//      every type no sibling names — before that, TREMOLO types 0/2/4 had only their `lt 8,00` page). When nothing
//      is left on a known firmware, the newest firmware decides; when nothing is left at all, every variant takes
//      part (degenerate data);
//   1. the key: a variant the generator folded from a page-level selector names that selector
//      (`selectorParamName`, e.g. DELAY_TYPE: the Delay's routing type, not its model selector DELAY_MODEL;
//      REVERB_BASETYPE, not the reverb's type REVERB_TYPE), so its `value` is that selector's CURRENT ordinal
//      (`selectors`; see SelectorValues). An unknown selector value keys nothing (→ the folded family's default
//      variant), never the type value, which is another selector's. A caller without a selector lookup keys by the
//      type value;
//   2. variants whose `value` list contains the key win (the normal per-type case);
//   3. else the unconditional (value === null) variants — the firmware-only-versioned Amp block, whose
//      variants all carry value:null but differ by `fw`, and a folded family's catch-all default;
//   4. else every remaining variant.
// Within the winning set, firmware siblings collapse to the one for the firmware (preferFw: a legacy and a current
// variant of the same type, MULTITAP's `lt 9,02` / `gtet 9,02` pairs, keep the current one), then prefer the
// firmware-pinned variant (amp DISTORT ships every historical fw layout with exactly one pinned:true), else the
// variant named `preferName` (a per-family hint, see AM4_PREFERRED_VARIANT), else the first in editor order.
const selectVariant = (
  block: EditorBlockLayout, typeValue: number | undefined, selectors: SelectorValues | undefined, fw: number, preferName?: string,
): EditorLayoutVariant | undefined => {
  if (!block.variants.length) return undefined;
  const existing = (at: number) => block.variants.filter((v) => fwGateHolds(v.fw, at) && v.pages.some((p) => fwGateHolds(p.fw, at)));
  let at = fw;
  let variants = existing(at);
  if (!variants.length && at !== NEWEST_FW) variants = existing((at = NEWEST_FW));
  if (!variants.length) variants = block.variants;
  const selectorName = variants.find((v) => v.selectorParamName)?.selectorParamName;
  const key = selectorName !== undefined && selectors ? selectors(selectorName) : typeValue;
  let cands = key == null ? [] : variants.filter((v) => parseSelectorValues(v.value).includes(key));
  if (!cands.length) cands = variants.filter((v) => v.value == null);
  if (!cands.length) cands = variants;
  cands = preferFw(cands, at);
  return cands.find((v) => v.pinned) ?? (preferName ? cands.find((v) => v.name === preferName) : undefined) ?? cands[0];
};

// Lookup from an editor selector parameter symbol (e.g. 'DISTORT_EQTYPE', 'DISTORT_TYPE') to the block's
// CURRENT ordinal of that param — the number the editor's variant / page `value` lists name — or undefined when
// unknown. The driver builds this from the block's live read: the family type selector answers with the type
// already decoded in blockParams, a selector served as an enum with the ordinal it decoded, any other selector
// (a dial, or a row the response does not list: REVERB_BASETYPE is a `count` float row) with the ordinal read from
// its RAW body value (gen3 `selectorOrdinal`: the raw value within the row's top ordinal or too small to be a scaled
// reading — base types 9 / 10 beyond the row's 0..8 — else unscaled) — never a dial's display value (raw 6 = base
// type 6 displays as 0.0007).
export type SelectorValues = (selectorParamName: string) => number | undefined;

// Parse an editor firmware bound ("maj,min", e.g. "6,03" / "12,00") into a comparable integer. Absent → 0.
const fwBound = (v?: string): number => {
  if (!v) return 0;
  const [maj = 0, min = 0] = v.split(',').map((s) => Number(s.trim()) || 0);
  return maj * 1000 + min;
};

/** The connected device's firmware (`major.minor` as the device reports it, e.g. 13.0 → { major: 13, minor: 0 }),
 *  which the editor layouts' firmware gates (`lt` / `gtet`) are evaluated against. Null or absent: not known — the
 *  layout is resolved for the newest firmware. */
export type LayoutFirmware = { major: number; minor: number } | null;

/** The firmware level the newest firmware stands for: every `gtet` gate holds, no `lt` gate does. */
const NEWEST_FW = Number.POSITIVE_INFINITY;

/** A firmware on the scale of `fwBound` (13.0 → 13000, 9.02 → 9002); the newest firmware when it is not known. */
export const layoutFirmwareLevel = (fw: LayoutFirmware | undefined): number =>
  fw && Number.isInteger(fw.major) && Number.isInteger(fw.minor) && fw.major >= 0 && fw.minor >= 0 ? fw.major * 1000 + fw.minor : NEWEST_FW;

/** Does an editor firmware gate hold on the firmware level `fw`? No gate always holds; `gtet` = at least that
 *  firmware, `lt` = below it, both = the range in between. */
const fwGateHolds = (gate: EditorFwRange | undefined, fw: number): boolean =>
  !gate || ((gate.gtet == null || fw >= fwBound(gate.gtet)) && (gate.lt == null || fw < fwBound(gate.lt)));

// Among same-named siblings (pages, or controls) that differ only by firmware gate, keep the one(s) that
// apply to the NEWEST firmware — deterministic, no live firmware version needed:
//   • a `gtet` (>=) sibling supersedes everything → keep the single highest `gtet`;
//   • else null-gated (always-applicable) siblings supersede `lt`-only ones → keep the null-gated ones;
//   • else (only `lt`-only siblings) the newest firmware reaches the highest `lt` bound → keep that one.
// With no firmware gates in the set the siblings are genuinely distinct → all kept. (The layout resolution removes
// every `lt`-gated sibling before it gets here — none applies to the newest firmware — so the last rule only
// serves a caller that did not.)
const preferNewestFw = <T extends { fw?: EditorFwRange }>(items: T[]): T[] => {
  if (items.length <= 1) return items;
  if (!items.some((i) => i.fw && (i.fw.gtet || i.fw.lt))) return items;
  const gtet = items.filter((i) => i.fw?.gtet);
  if (gtet.length) return [gtet.reduce((a, b) => (fwBound(b.fw!.gtet) > fwBound(a.fw!.gtet) ? b : a))];
  const nullGated = items.filter((i) => !i.fw?.gtet && !i.fw?.lt);
  if (nullGated.length) return nullGated;
  return [items.reduce((a, b) => (fwBound(b.fw!.lt) > fwBound(a.fw!.lt) ? b : a))];
};

// Same-named firmware siblings whose gates all hold on the firmware level `fw`: the newest firmware → preferNewestFw;
// a known firmware → the most specific gate wins, like a versioned editor page would be picked: the highest `gtet`
// bound, then the lowest `lt` bound (a gated sibling beats an ungated one). One sibling is kept, the first on a tie
// (the generator emits some pages twice); with no gate in the set every sibling is kept (genuinely distinct).
const preferFw = <T extends { fw?: EditorFwRange }>(items: T[], fw: number): T[] => {
  if (fw === NEWEST_FW) return preferNewestFw(items);
  if (items.length <= 1) return items;
  if (!items.some((i) => i.fw && (i.fw.gtet || i.fw.lt))) return items;
  const low = (i: T) => (i.fw?.gtet ? fwBound(i.fw.gtet) : Number.NEGATIVE_INFINITY);
  const high = (i: T) => (i.fw?.lt ? fwBound(i.fw.lt) : Number.POSITIVE_INFINITY);
  return [items.reduce((a, b) => (low(b) > low(a) || (low(b) === low(a) && high(b) < high(a)) ? b : a))];
};

// Selector filter for one group of same-named pages: a page with no selector value is always kept; a
// selector-gated page is kept iff the block's CURRENT selector value is in its value list. A gated page
// with an EMPTY value list is the group's DEFAULT — the editor's catch-all, applying to every selector
// value its explicit siblings don't name (the Amp block ends each of its Ideal/Authentic groups with
// one; without it, the ~2/3 of amp models with no explicit Ideal page get no Ideal tab at all). It is
// used only when nothing explicit matches. When the current value is unknown (selector not resolvable)
// we never include the whole set — prefer the page whose list contains the block's type value, else the
// group's default, else the first explicitly-gated page in editor order.
const filterPagesBySelector = (
  group: EditorLayoutPage[],
  typeValue: number | undefined,
  selectors?: SelectorValues,
): EditorLayoutPage[] => {
  const isGated = (p: EditorLayoutPage) => p.selectorParamName != null && p.value != null;
  const gated = group.filter((p) => isGated(p) && parseSelectorValues(p.value).length > 0);
  const dflt = group.filter((p) => isGated(p) && parseSelectorValues(p.value).length === 0);
  if (!gated.length && !dflt.length) return group; // nothing selector-gated → all pages always apply
  const ungated = group.filter((p) => !isGated(p));
  const cur = selectors?.((gated[0] ?? dflt[0])!.selectorParamName!);
  if (cur != null) {
    // known current value → strict membership, falling back to the group's default page
    const hit = gated.filter((p) => parseSelectorValues(p.value).includes(cur));
    return [...ungated, ...(hit.length ? hit : dflt)];
  }
  const byType = typeValue != null ? gated.filter((p) => parseSelectorValues(p.value).includes(typeValue)) : [];
  const fallback = dflt.length ? dflt : gated.length ? [gated[0]!] : [];
  return [...ungated, ...(byType.length ? byType : fallback)];
};

// Drop the controls the firmware level `fw` does not show: a control whose firmware gate does not hold. On the
// newest firmware that is every control with an `lt` bound (whether it also carries a `gtet` - a closed range -
// or not); controls with a `gtet`-only gate or no gate always apply there. One rule for row controls and
// page-level ones (`pageControls`; the key goes with the last control it held). Untouched pages and rows stay shared.
const pruneControlsByFw = (page: EditorLayoutPage, fw: number): EditorLayoutPage => {
  let touched = false;
  const prune = (controls: EditorLayoutRow['controls']): EditorLayoutRow['controls'] => {
    const kept = controls.filter((c) => {
      const drop = !fwGateHolds(c.fw, fw);
      if (drop) touched = true;
      return !drop;
    });
    return kept.length === controls.length ? controls : kept;
  };
  const rows: EditorLayoutRow[] = page.rows.map((row) => {
    const controls = prune(row.controls);
    return controls === row.controls ? row : { ...row, controls };
  });
  const { pageControls, ...rest } = page;
  const kept = pageControls && prune(pageControls);
  if (!touched) return page;
  return { ...rest, rows, ...(kept?.length ? { pageControls: kept } : {}) };
};

// Filter a variant's pages down to what the editor actually shows for the block's current state on the connected
// firmware (`firmware`; the newest firmware when it is not known): pages whose firmware gate does not hold are
// dropped (on the newest firmware every `lt`-gated page, a lone one included), the rest group by display name
// (same-named pages are selector/firmware siblings), each group collapses to the selector-matching page(s),
// firmware siblings collapse to the one for the firmware (preferFw), and per-control firmware gates prune the
// controls the firmware does not show. Order preserved.
export const resolveLayoutPages = (
  pages: EditorLayoutPage[],
  typeValue?: number,
  selectors?: SelectorValues,
  firmware?: LayoutFirmware,
): EditorLayoutPage[] => resolvePagesAt(pages, typeValue, selectors, layoutFirmwareLevel(firmware));

const resolvePagesAt = (pages: EditorLayoutPage[], typeValue: number | undefined, selectors: SelectorValues | undefined, fw: number): EditorLayoutPage[] => {
  const order: string[] = [];
  const groups = new Map<string, EditorLayoutPage[]>();
  for (const p of pages) {
    if (!fwGateHolds(p.fw, fw)) continue;
    if (!groups.has(p.name)) { groups.set(p.name, []); order.push(p.name); }
    groups.get(p.name)!.push(p);
  }
  const out: EditorLayoutPage[] = [];
  for (const name of order) {
    const kept = preferFw(filterPagesBySelector(groups.get(name)!, typeValue, selectors), fw);
    for (const p of kept) out.push(pruneControlsByFw(p, fw));
  }
  return out;
};

// WP10 (T8): the codec now ships source-geometry fields on every page/row/control (stable page ids, row indexes,
// control ordinals and spans, and the resolver's/synthetic slots' ids). They are served only when the request asks
// for geometry (`?geometry=1`); without it the layout keeps the pre-WP10 shape, so the classic response and the
// goldens are unchanged by them. Returns the same objects when there is nothing to strip.
const stripControlGeometry = (c: EditorLayoutControl): EditorLayoutControl => {
  if (c.ord === undefined && c.span === undefined && c.oid === undefined && c.geo === undefined && c.synthetic === undefined) return c;
  const out = { ...c };
  delete out.ord;
  delete out.span;
  delete out.oid;
  delete out.geo;
  delete out.synthetic;
  return out;
};

const stripGeometry = (pages: EditorLayoutPage[]): EditorLayoutPage[] =>
  pages.map((page) => {
    const rows = page.rows.map((row) => {
      const controls = row.controls.map(stripControlGeometry);
      const touched = controls.some((c, i) => c !== row.controls[i]);
      if (row.index === undefined && !touched) return row;
      const out = { ...row, ...(touched ? { controls } : {}) };
      delete out.index;
      return out;
    });
    const pageControls = page.pageControls?.map(stripControlGeometry);
    const pageTouched = pageControls?.some((c, i) => c !== page.pageControls![i]) ?? false;
    const rowsTouched = rows.some((r, i) => r !== page.rows[i]);
    if (page.id === undefined && page.layoutName === undefined && page.geometry === undefined && !rowsTouched && !pageTouched) return page;
    const out = { ...page, ...(rowsTouched ? { rows } : {}), ...(pageControls ? { pageControls } : {}) };
    delete out.id;
    delete out.layoutName;
    delete out.geometry;
    return out;
  });

/** The firmware level a `layoutFrom`-resolved layout was ACTUALLY resolved at (the connected firmware, or the
 *  newest level when the connected firmware has no variant and the resolver fell back). Non-enumerable: it is
 *  serve-time context for the selection/revision stamping, never part of the wire layout. */
const LAYOUT_RESOLVED_FW: unique symbol = Symbol('forgefx.layoutResolvedFirmware');

/** The level `layout` was resolved at, on the `layoutFirmwareLevel` scale (see `layoutFrom`). `undefined` for a
 *  layout built by something that is not `layoutFrom` (a synthetic/test resolver), which reports the caller's
 *  firmware context unchanged. */
export const layoutResolvedFirmwareLevel = (layout: DeviceLayout): number | undefined =>
  (layout as unknown as { [LAYOUT_RESOLVED_FW]?: number })[LAYOUT_RESOLVED_FW];

// Resolve a family's editor layout to the wire DeviceLayout for the block's CURRENT state on the connected firmware
// (`firmware`, the newest when not known): the variant per selectVariant, its pages filtered to the current
// selector/firmware state (see resolveLayoutPages). A known firmware no variant exists on resolves as the newest.
// `graphKeys` (gen-3 grid units): stamp every graph slot with its normalised visual key (forgefx-midi
// stampGraphKeys → `graphKey` on the control), so a client can anchor the served `visuals` at the slot
// without knowing the raw widget tokens. Additive; slots without a visual stay unstamped.
// `geometry` (per call, the `?geometry=1` opt-in): resolve every page's source geometry from the profile's
// device geometry (T4) and stamp the layout's `source`; the same fields are stripped again otherwise (T8).
// The returned layout also carries the level it REALLY resolved at (non-enumerable; see
// `layoutResolvedFirmwareLevel`), so the serve-time stamping can report a fallback to the newest firmware.
export const layoutFrom = (
  layouts: DeviceEditorLayouts,
  preferredVariant: Record<string, string>,
  opts: { graphKeys?: boolean; device: DeviceLayoutSource['device']; editorGeometry?: EditorDeviceGeometry | null }
) =>
  (
    family: string, typeValue?: number, selectors?: SelectorValues, firmware?: LayoutFirmware, served?: { geometry?: boolean },
  ): DeviceLayout | undefined => {
    const block = layouts[family];
    if (!block) return undefined;
    let fw = layoutFirmwareLevel(firmware);
    const variant = selectVariant(block, typeValue, selectors, fw, preferredVariant[family]);
    if (!variant) return undefined;
    // the variant was picked on the newest firmware when none exists on the connected one: its pages are resolved
    // on that level too, so the block is never served a variant without pages
    if (fw !== NEWEST_FW && !(fwGateHolds(variant.fw, fw) && variant.pages.some((p) => fwGateHolds(p.fw, fw)))) fw = NEWEST_FW;
    const resolved = resolvePagesAt(variant.pages, typeValue, selectors, fw);
    const geo = served?.geometry === true ? opts.editorGeometry ?? null : null;
    // order: pages → (geometry) resolved occurrence rects → visual graph keys → (no geometry) strip
    const shaped = geo ? resolved.map((page) => resolvePageGeometry(page, geo)) : resolved;
    const stamped = opts.graphKeys ? stampGraphKeys(block.family, shaped) : shaped;
    const pages = geo ? stamped : stripGeometry(stamped);
    const layout: DeviceLayout = {
      editorName: block.editorName,
      family: block.family,
      variantName: variant.name,
      variantValue: variant.value,
      ...(variant.fw ? { fw: variant.fw } : {}),
      ...(variant.pinned ? { pinned: true } : {}),
      pages,
      ...(geo
        ? {
            source: {
              device: opts.device,
              editor: geo.editor,
              editorVersion: geo.editorVersion,
              schema: EDITOR_GEOMETRY_SCHEMA,
              revision: block.revision ?? layoutDigest(block),
              codecVersion: CODEC_VERSION,
            },
          }
        : {}),
    };
    Object.defineProperty(layout, LAYOUT_RESOLVED_FW, { value: fw, enumerable: false });
    return layout;
  };

// AM4 block-name → catalog family symbol (the AM4_LAYOUTS key). Most AM4 blocks match SLUG_FAMILY, but
// the AM4 catalog names its compressor `compressor` (not `comp`) and its volume/pan block `volpan`
// (not `volume`), so this map is explicit rather than piggy-backing the gen-3 SLUG_FAMILY table.
const AM4_FAMILY_BY_BLOCK: Record<string, string> = {
  amp: 'DISTORT', compressor: 'COMP', geq: 'GEQ', peq: 'PEQ', reverb: 'REVERB', delay: 'DELAY',
  chorus: 'CHORUS', flanger: 'FLANGER', rotary: 'ROTARY', phaser: 'PHASER', wah: 'WAH', volpan: 'VOLUME',
  tremolo: 'TREMOLO', filter: 'FILTER', drive: 'FUZZ', enhancer: 'ENHANCER', gate: 'GATE',
};
// The AM4 DISTORT layout used to hold two unconditional (value-less) variants: the device-global setup pages
// ('Global': Audio / Footswitches / MIDI / Remote / Global) listed first, and the actual 'Amp' editor, and plain
// first-wins selection served the global pages on the AM4 amp block. The codec's layouts now file the global pages
// under their own GLOBAL family (editorName 'Amp' on DISTORT); the hint stays so a regenerated layout that mixes
// them again still serves the amp editor on the amp block.
const AM4_PREFERRED_VARIANT: Record<string, string> = { DISTORT: 'Amp' };
const am4LayoutOf = layoutFrom(AM4_LAYOUTS, AM4_PREFERRED_VARIANT, { device: 'am4' });
/** Editor-authentic layout for an AM4 block (by its lowercase block name, e.g. 'amp'/'drive'), for the
 *  block's current type value (and firmware, when known: see LayoutFirmware). Controls join to the AM4 catalog by
 *  cacheId in the codec; unresolved paramIds ride through as null (display-only). Undefined for a block with no AM4
 *  layout. */
export const am4LayoutFor = (block: string, typeValue?: number, selectors?: SelectorValues, firmware?: LayoutFirmware): DeviceLayout | undefined => {
  const family = AM4_FAMILY_BY_BLOCK[block.toLowerCase()];
  return family ? am4LayoutOf(family, typeValue, selectors, firmware) : undefined;
};

// FC + Modifier address models (FM3-decoded; other devices not decoded yet). Lets the client compute
// (eid,pid) for any footswitch field / modifier field without hard-coding paramIds.
// One FC param-base field: gen-3 FC params are addressed as `base + config*stride (+ index)`.
// FM3 fields carry base/width/stride; FM9 the same; the III's carry base/width (stride = width).
export type FcFieldDef = { base?: number; width?: number; stride?: number; pid?: number; paramName?: string };
export type FcModel = {
  effectId: number;
  paramsWidth: number;
  /** Total addressable FC configs (FM3: layouts×configsPerLayout; FM9/III: 108). */
  configs: number;
  fields: Readonly<Record<string, FcFieldDef>>;
  categories?: Readonly<Record<number, string>>;
  labelModes?: Readonly<Record<number, string>>;
  /** True when the device supports the live per-switch state read (`fcReadState`). FM3 only —
   *  FM9/III expose the address model here but their (layout,view,switch) decomposition and
   *  label/LED-colour bases are not statically recovered, so live reads stay gated. */
  liveState: boolean;
  // ── FM3-only live-read geometry + display metadata (present when liveState) ──
  switches?: number;
  views?: number;
  layouts?: number;
  configsPerLayout?: number;
  labelLen?: number;
  colors?: Readonly<Record<number, { name: string; hex: string }>>;
  functions?: typeof FM3_FC_FUNCTIONS;
  channels?: readonly string[];
};
export type ModSource = { name: string; ordinal: number };
export type ModModel = {
  /** effectId of modifier slot 1; slot N (1-based) = effectId + (N-1). */
  effectId: number;
  slotCount: number;
  /** field → { pid }. Binding uses source(0)/targetEffectId(8)/targetParam(9). */
  fields: Readonly<Record<string, { pid: number }>>;
  /** Known modulation sources (name → MOD_CTRLID ordinal). Empty when the device's source
   *  enum is runtime-built and not yet captured (FM9/III) — binding still works. */
  sources: readonly ModSource[];
  /** Note on why `sources` may be empty (device-specific, capture-pending). */
  sourcesNote?: string;
};
const FM3_FC_MODEL: FcModel = {
  effectId: FM3_FC_EFFECT_ID,
  paramsWidth: FM3_FC_PARAMS_WIDTH,
  configs: FM3_FC_LAYOUT_COUNT * FM3_FC_CONFIGS_PER_LAYOUT,
  fields: FM3_FC_FIELDS,
  categories: FM3_FC_CATEGORIES,
  labelModes: FM3_FC_LABEL_MODES,
  liveState: true,
  switches: FM3_FC_SWITCHES,
  views: FM3_FC_VIEWS,
  layouts: FM3_FC_LAYOUT_COUNT,
  configsPerLayout: FM3_FC_CONFIGS_PER_LAYOUT,
  labelLen: FM3_FC_LABEL_LEN,
  colors: FM3_FC_COLORS,
  functions: FM3_FC_FUNCTIONS,
  channels: FM3_FC_CHANNELS,
};
const FM3_MOD_MODEL: ModModel = {
  effectId: FM3_MOD_EFFECT_ID,
  slotCount: FM3_MOD_SLOT_COUNT,
  fields: FM3_MOD_FIELDS,
  sources: FM3_MOD_SOURCES.map((s) => ({ name: s.name, ordinal: s.ordinal }))
};

// FM9 + Axe-Fx III FC address models (binary-confirmed bases; live per-switch read NOT supported —
// their config decomposition + label/colour bases are capture-only). Exposed via /fc/model so Axis
// can compute + read/write FC params through the generic (eid 199, pid) path.
const FM9_FC_MODEL: FcModel = {
  effectId: FM9_FC_EFFECT_ID,
  paramsWidth: FM9_FC_PARAMS_WIDTH,
  configs: FM9_FC_CONFIGS,
  fields: FM9_FC_FIELDS,
  categories: FM9_FC_CATEGORIES,
  labelModes: FM9_FC_LABEL_MODES,
  liveState: false,
  // Device-true geometry (binary-mined): 9 layouts (index 8 = Master) x 12 switch slots; config =
  // layout * configsPerLayout + switchSlot. NO `views` — that paging is an FM3-only UI concept.
  layouts: FM9_FC_LAYOUTS,
  configsPerLayout: FM9_FC_CONFIGS_PER_LAYOUT,
  switches: FM9_FC_SWITCH_SLOTS_PER_LAYOUT,
};
const AXE3_FC_MODEL: FcModel = {
  effectId: AXE3_FC_EFFECT_ID,
  paramsWidth: AXE3_FC_PARAMS_WIDTH,
  configs: AXE3_FC_CONFIGS,
  fields: AXE3_FC_FIELDS,
  liveState: false,
};
// FM9 + III modifier models: field map is binary-confirmed (source 0 / targetEffectId 8 /
// targetParam 9) so /mod/bind works; the source enum is runtime-built and not yet captured.
const FM9_MOD_MODEL: ModModel = {
  effectId: FM9_MOD_EFFECT_ID,
  slotCount: FM9_MOD_SLOT_COUNT,
  fields: FM9_MOD_FIELDS,
  sources: [],
  sourcesNote: 'FM9 modulation-source enum is runtime-built (device-specific) and not yet captured; do not reuse FM3 ordinals.'
};
const AXE3_MOD_MODEL: ModModel = {
  effectId: AXE3_MOD_EFFECT_ID,
  slotCount: AXE3_MOD_SLOT_COUNT,
  fields: AXE3_MOD_FIELDS,
  sources: [],
  sourcesNote: `Axe-Fx III modulation-source enum: ${AXE3_MOD_SOURCES_STATUS} — capture-pending; do not reuse FM3 ordinals.`
};

// Per-block monitor (meter) parameter tables — read-only pids + dB ranges, by parameterName.
// Surfaced via /preset/monitors so Axis can render meters from the standard per-block reads.
export type MonitorParams = Readonly<Record<string, { family: string; pid: number; role: string; minDb?: number; maxDb?: number; widgetConfirmed: boolean }>>;
const MONITOR_PARAMS_BY_MODEL: Record<number, MonitorParams> = {
  0x10: AXE3_MONITOR_PARAMS,
  0x11: FM3_MONITOR_PARAMS,
  0x12: FM9_MONITOR_PARAMS,
};

// The model-roster entry shape ForgeFX surfaces to the UI (value + name + lineage). FM3's
// fractal-midi rosters already carry this exact shape (Fm3TypeModel); FM9/III synthesize it.
export type TypeModel = { value: number; name: string; manufacturer: string | null; basedOn: string | null };

// pack slug → gen-3 catalog family (shared across FM3/FM9 — family names are the same)
export const SLUG_FAMILY: Record<string, string> = {
  amp: 'DISTORT', cab: 'CABINET', drive: 'FUZZ', comp: 'COMP', multicomp: 'MULTICOMP',
  peq: 'PEQ', geq: 'GEQ', reverb: 'REVERB', delay: 'DELAY', multitap: 'MULTITAP',
  chorus: 'CHORUS', flanger: 'FLANGER', phaser: 'PHASER', rotary: 'ROTARY', tremolo: 'TREMOLO',
  pitch: 'PITCH', wah: 'WAH', filter: 'FILTER', formant: 'FORMANT', enhancer: 'ENHANCER',
  mixer: 'MIXER', volume: 'VOLUME', input: 'INPUT', output: 'OUTPUT', gate: 'GATE',
  synth: 'SYNTH', ringmod: 'RINGMOD', looper: 'LOOPER', resonator: 'RESONATOR',
  megatap: 'MEGATAP', tentap: 'TENTAP', plex: 'PLEX', send: 'FDBKSEND', return: 'FDBKRET',
  multiplexer: 'MULTIPLEXER'
};

export type ParamDef = { paramId: number; name: string; displayLabel?: string; unit?: string };
// A profile row is the codec's `RangeDef` (what the catalogs and the cache builder produce, so the codec's
// row predicates and fingerprint take it as is), plus `synthetic`: a static row derived from a param table's
// inline bounds instead of read from a device cache (see AXE3_RANGES). Its typecode is 0 and its kind a
// guess, so it never takes part in a fingerprint comparison.
export type RangeDef = CodecRangeDef & { synthetic?: true };
type ParamsByFamily = Record<string, ParamDef[]>;
type Ranges = Record<string, Record<number, RangeDef>>;
type RangeSections = Record<string, { stride: number; recordCount: number }>;

/** Friendly param label: the catalog displayLabel, else tidy the raw NAME (strip family prefix, _→space). */
export function paramLabel(p: { displayLabel?: string; name: string }): string {
  return p.displayLabel ?? p.name.replace(/^[A-Z0-9]+_/, '').replace(/_/g, ' ');
}

/** Where a runtime profile came from, normalised from `built.meta.source`: an editor-cache import
 *  (the codec's raw byte-source value 'bytes' counts as one), a live walk, a pulled cloud profile, an
 *  imported definitions file (`.axisdefs`), or anything else. */
export type ProfileSource = 'editor-cache' | 'live' | 'cloud' | 'axisdefs' | 'unknown';

/** Provenance and raw rows of the runtime profile a `DeviceProfile` was layered from. Set only by
 *  `runtimeProfileFrom`; the static profiles carry none. The param index (drivers/paramIndex.ts) compares
 *  these against the bundled catalog to decide what is new, removed or renamed on the connected firmware. */
export interface ProfileFacts {
  source: ProfileSource;
  /** `isByteExactProfile(built.meta)`: the document as a whole (its best source), what the capabilities show. Whether a
   *  given family's rows are byte-exact is `isByteExactFamily` — every consumer of the rows asks that one. */
  byteExact: boolean;
  /** Are the rows of `family` byte-exact device data (`familyByteExactness`)? A merged profile document decides per
   *  family: the source that provides the family's existence facts (`provenance.existence`) is an editor cache (of
   *  any origin — a cloud or file editor-cache source counts for display as `isByteExactProfile` counts cloud bytes;
   *  walk bounds and hints never read this, see services/deviceCache.ts `localByteSource`). A family a live source
   *  provides gets the live guards (no kind re-classification, no placeholder over a catalog row, no stride shrink).
   *  A legacy (format-1) document: `byteExact` for every family. */
  isByteExactFamily(family: string): boolean;
  /** Effect ids the document's persisted block map binds with confidence `confirmed` (a block the catalog does not
   *  place, matched to a section or walked live). Empty for a legacy document. */
  confirmedBlocks: ReadonlySet<number>;
  /** The document's editor-cache sections (`sections` with `space: 'section'`): what a placed block the catalog
   *  cannot place is matched against by its bulk read (the runtime `likely`, `matchBulkShape`). Empty for a legacy
   *  document and for one without an editor-cache source. */
  byteSections: readonly DerivedSection[];
  /** `built.firmware`, when the doc carries one. */
  firmware: string | null;
  /** `built.ranges` verbatim (placeholder rows included). */
  ranges: Readonly<Record<string, Readonly<Record<number, CodecRangeDef>>>>;
  /** `built.enumOverrides` verbatim (the device's label lists). */
  enumLabels: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  /** family → pids whose EFFECTIVE row was taken from the profile by the merge. Not set for the rows a live
   *  profile skips: placeholders, and kind conflicts that keep the catalog row. */
  appliedRows: Readonly<Record<string, ReadonlySet<number>>>;
  /** Families flagged by `familyAssignmentSuspects`: the cache section looks assigned to the wrong family.
   *  Their rows, labels, sections and rosters were NOT merged. */
  suspectFamilies: readonly string[];
}

export interface DeviceProfile {
  model: number; // SysEx model byte (f[4])
  key: string; // 'fm3' | 'fm9'
  name: string;
  rows: number; // routing-grid dimensions
  cols: number;
  // How many of each block FAMILY this specific unit can actually run. The gen-3 protocol reserves
  // an ID range per family (Amp = eid 58..61) but a given unit allows far fewer — the FM3 has ONE
  // amp, not four. These device-true counts aren't in fractal-midi or the editor cache (they're
  // baked into the editor binary), so they live here, transcribed from Fractal's "Product BLOCKS
  // Comparison" (Blocks Guide) + the wiki "Current hardware" table. Unlisted families fall back to
  // `defaultInstances` (1) — i.e. only families listed with ≥2 get multiple palette instances.
  defaultInstances: number;
  instanceLimits: Record<string, number>; // slug → device-true instance count (≥2 only; rest = 1)
  params: ParamsByFamily;
  ranges: Ranges;
  /** Device-true fn=0x1F channel-block wire stride by family. Do not derive this from max(paramId); tables include special high ids. */
  rangeSections: RangeSections;
  rosterFor(slug: string): TypeModel[];
  enumLabelsFor(family: string, paramId: number): string[] | undefined;
  /** Cab IR names per bank (Factory 1/2, Legacy, Scratchpad) — for the cab IR picker. {} if the device has none. */
  cabIrs(): Record<string, string[]>;
  /** effectId → catalog family, incl. virtual effects (GLOBAL=1, Controllers=2, Modifier=3, FC=199). A runtime profile
   *  adds the block-map overlay: an effect id the applied document's block map binds `confirmed` resolves to the
   *  entry's key (a catalog family, `section:<tag>` or `block:<eid>`). */
  familyForEffectId(eid: number): string | undefined;
  /** The block-map entry of an effect id the catalog cannot place on its own: the static effect-id table's `roster`
   *  entries (Axe-Fx III, FORGEFX-45), else (runtime profile) the applied document's persisted entry for an effect id
   *  the static tables do not place. Undefined for every catalog block and every unknown one without an entry. How a
   *  block is served per entry: drivers/blockMapState.ts. */
  blockMapFor?(eid: number): BlockMapEntry | undefined;
  /** Editor-authentic UI layout for a family, resolved to the block-type/firmware variant selected by
   *  the block's CURRENT state: its type value (`typeValue`), or the value of the selector a folded variant names
   *  (`selectors`); the variant's pages are further filtered to the block's current selector state via `selectors`
   *  and everything to the connected firmware (`firmware`; the newest firmware when it is not known), see
   *  selectVariant / resolveLayoutPages. Undefined if none. */
  layoutFor(family: string, typeValue?: number, selectors?: SelectorValues, firmware?: LayoutFirmware, served?: { geometry?: boolean }): DeviceLayout | undefined;
  /** The raw editor layouts `layoutFor` resolves from (family → block → variants → pages → rows → controls).
   *  Kept so `layoutWidgetIndex` can read which widget the editor draws for a parameter id. */
  editorLayouts?: DeviceEditorLayouts;
  /** The device's editor metric tables (canvas, widget footprints, page templates), when the model has them
   *  (`<DEV>_EDITOR_GEOMETRY`; null on the AM4). `layoutFor` resolves page geometry from them on `?geometry=1`,
   *  and the `layoutGeometry` capability is derived from their presence. */
  editorGeometry?: EditorDeviceGeometry | null;
  /** Firmware the bundled catalog (ranges, enum labels, strides) was generated from, e.g. '12.0'; null
   *  when that is not settled for the device. A running firmware that equals it needs no profile. */
  catalogFirmware: string | null;
  /** Runtime profile only (`runtimeProfileFrom`): where it came from and which rows the merge took. */
  profileFacts?: ProfileFacts;
  /** Runtime profile only: the static profile it was layered over. */
  staticBase?: DeviceProfile;
  /** Foot Controller address model. FM3 supports live state read; FM9/III expose the address model only. */
  fcModel?: FcModel;
  /** Modifier address model. Field map (bind) confirmed on FM3/FM9/III; source enum FM3-only for now. */
  modModel?: ModModel;
  /** Per-block monitor (meter) param table (paramName → {pid, role, dB range}); undefined if none. */
  monitorParams?: MonitorParams;
  /** Scene/channel write wire shape. FM3-Edit uses fn=0x01 raw-value frames; other Gen3 units stay on spec frames until capture-confirmed. */
  sceneChannelWriteMode?: 'spec' | 'fm3-edit-fn01';
}

// Every gen-3 device now ships its enum vocabulary FAMILY-shaped in forgefx-midi
// (family → paramId → labels[], mined complete from each editor's own
// effectDefinitions cache) — FM9/III are uniform with FM3. Shared helpers:
// TODO(lineage): these read-roster names carry no manufacturer/basedOn. forgefx-midi/shared exposes
// runLineageLookup(), but it is AM4-block-name-oriented (fuzzy score over LINEAGE_BLOCKS) and needs a
// (block_type, name) ask this generic helper has no family context for — so lineage is left null here.
// The device-cache path (runtimeProfileFrom below) DOES preserve lineage: it overlays the static
// roster's manufacturer/basedOn onto the device-true cache names.
const recToRoster = (r: Record<number, string>): TypeModel[] => {
  const out: TypeModel[] = [];
  for (const [k, name] of Object.entries(r)) out[Number(k)] = { value: Number(k), name, manufacturer: null, basedOn: null };
  return out;
};
const recToLabels = (r: Record<number, string>): string[] => {
  const out: string[] = [];
  for (const [k, name] of Object.entries(r)) out[Number(k)] = name;
  return out;
};
/** The family's user-facing model selector: `<FAM>_MODEL` where it exists
 *  (DELAY — `DELAY_TYPE` is the 8-value MONO/STEREO routing enum, the real
 *  model list lives on `DELAY_MODEL`; cache-confirmed FM3/FM9/III), else the
 *  `<FAM>_TYPE` param. */
const modelSelectorPid = (params: ParamsByFamily, fam: string): number | undefined => {
  const defs = params[fam] ?? [];
  return (defs.find((p) => p.name === `${fam}_MODEL`) ?? defs.find((p) => p.name === `${fam}_TYPE`))?.paramId;
};
/** FM3-style roster/labels over a family-shaped enum-override table. */
const familyShapedRosterFor = (params: ParamsByFamily, enums: Record<string, Record<string, string[]>>) =>
  (slug: string): TypeModel[] => {
    const fam = SLUG_FAMILY[slug.toLowerCase()];
    if (!fam) return [];
    const pid = modelSelectorPid(params, fam);
    const labels = pid != null ? enums[fam]?.[String(pid)] : undefined;
    return labels ? labels.map((name, value) => ({ value, name, manufacturer: null, basedOn: null })) : [];
  };
const familyShapedEnumLabels = (enums: Record<string, Record<string, string[]>>) =>
  (family: string, paramId: number): string[] | undefined => enums[family]?.[String(paramId)];

const fm9Params = FM9_PARAMS_BY_FAMILY as unknown as ParamsByFamily;
const fm9Enums = FM9_ENUM_OVERRIDES as unknown as Record<string, Record<string, string[]>>;
const fm9RosterFor = familyShapedRosterFor(fm9Params, fm9Enums);
const fm9EnumLabels = familyShapedEnumLabels(fm9Enums);

// FM3 ships its device-true data IN fractal-midi (uniform with FM9/III): FM3_ROSTERS = slug → model
// list (already the {value,name,manufacturer,basedOn} shape, so no synthesis), FM3_ENUM_OVERRIDES =
// family → paramId → labels[], FM3_CAB_IRS = bank → IR names. ForgeFX is now a thin consumer.
const fm3Rosters = FM3_ROSTERS as unknown as Record<string, Fm3TypeModel[]>;
const fm3Enums = FM3_ENUM_OVERRIDES as unknown as Record<string, Record<string, string[]>>;
const fm3CabIrs = FM3_CAB_IRS as unknown as Record<string, string[]>;
const fm3Params = FM3_PARAMS_BY_FAMILY as unknown as ParamsByFamily;
const fm3EnumRosterFor = familyShapedRosterFor(fm3Params, fm3Enums);
function fm3RosterFor(slug: string): TypeModel[] {
  const explicit = fm3Rosters[slug.toLowerCase()] as TypeModel[] | undefined;
  if (explicit?.length) return explicit;
  // Fallback (mirrors fm9RosterFor/axe3RosterFor): families without a pre-baked roster still ship their
  // sub-model list as the enum-override on the model-selector param (<FAM>_MODEL where it exists, else
  // <FAM>_TYPE) — chorus/phaser/tremolo/filter/flanger…
  return fm3EnumRosterFor(slug);
}
function fm3EnumLabels(family: string, paramId: number): string[] | undefined {
  return fm3Enums[family]?.[String(paramId)];
}

// Axe-Fx III ranges: device-true AXE3_RANGES (mined from the III editor cache, fw 32.6 era) merged
// over the param table's inline displayMin/Max. Cache placeholder rows (all-zero float rows kept 1:1
// for wire-stride math) carry no display info — inline bounds win there; informative cache rows win
// everywhere else (they're the newer authority).
const CONT_UNITS = new Set(['numeric', 'knob_0_10', 'knob_0_20', 'db', 'hz', 'ms', 'seconds', 'percent', 'bipolar_percent', 'ratio', 'semitones', 'degrees']);
const axe3Params = AXE3_PARAMS as unknown as Record<string, (ParamDef & { displayMin?: number; displayMax?: number })[]>;
const axe3DeviceRanges = AXE3_DEVICE_RANGES as unknown as Ranges;
const AXE3_RANGES: Ranges = (() => {
  const out: Ranges = {};
  for (const [fam, list] of Object.entries(axe3Params)) {
    out[fam] = {};
    for (const p of list) {
      if (p.displayMin == null || p.displayMax == null) continue;
      out[fam][p.paramId] = { kind: CONT_UNITS.has(p.unit ?? '') ? 'float' : 'enum', displayMin: p.displayMin, displayMax: p.displayMax, scale: 1, step: 0, typecode: 0, synthetic: true };
    }
  }
  for (const [fam, rows] of Object.entries(axe3DeviceRanges)) {
    out[fam] ??= {};
    for (const [pid, r] of Object.entries(rows)) {
      if (r.kind === 'float' && r.displayMin === r.displayMax) continue; // placeholder row
      out[fam][Number(pid)] = r;
    }
  }
  return out;
})();
// III type ROSTERS + enum labels. Device-true AXE3_ENUM_OVERRIDES first (complete, fw-current, incl.
// the 10 families GEN3_READ_ROSTERS never had and the DELAY_MODEL list); then the legacy read rosters
// (`Record<number,string>`, normalize via recToRoster — never `.map`); then the effect-type overlay.
// Some (e.g. CABINET) have none anywhere — those degrade to [] (III IR/cab names are read live).
const axe3Enums = AXE3_ENUM_OVERRIDES as unknown as Record<string, Record<string, string[]>>;
const axe3ReadRosters = GEN3_READ_ROSTERS as unknown as Record<string, Record<number, string>>;
const axe3DeviceRosterFor = familyShapedRosterFor(axe3Params as unknown as ParamsByFamily, axe3Enums);
const axe3DeviceEnumLabels = familyShapedEnumLabels(axe3Enums);
function axe3RosterFor(slug: string): TypeModel[] {
  const device = axe3DeviceRosterFor(slug);
  if (device.length) return device;
  const fam = SLUG_FAMILY[slug.toLowerCase()];
  if (!fam) return [];
  const read = axe3ReadRosters[`${fam}_TYPE`];
  if (read) return recToRoster(read);
  const ov = axe3Enum(`${fam}_TYPE`)?.values as Record<number, string> | undefined;
  return ov ? recToRoster(ov) : [];
}
function axe3EnumLabels(family: string, paramId: number): string[] | undefined {
  const device = axe3DeviceEnumLabels(family, paramId);
  if (device) return device;
  const p = axe3Params[family]?.find((x) => x.paramId === paramId);
  const ov = p ? (axe3Enum(p.name)?.values as Record<number, string> | undefined) : undefined;
  if (!ov) return undefined;
  const labels = recToLabels(ov);
  return labels.length ? labels : undefined;
}

export const PROFILES: Record<number, DeviceProfile> = {
  0x10: {
    model: 0x10, key: 'axe3', name: 'Axe-Fx III', rows: 6, cols: 14,
    defaultInstances: 1,
    instanceLimits: { amp: 2, cab: 2, drive: 4, comp: 4, multicomp: 2, geq: 4, peq: 4, filter: 4, volume: 4, gate: 4, mixer: 4, multiplexer: 2, input: 5, output: 4, chorus: 2, flanger: 2, phaser: 2, rotary: 2, tremolo: 2, wah: 2, formant: 2, enhancer: 2, resonator: 2, reverb: 2, delay: 4, multitap: 2, megatap: 2, tentap: 2, plex: 2, pitch: 2, synth: 2, send: 2, return: 2 },
    params: axe3Params as unknown as ParamsByFamily,
    ranges: AXE3_RANGES,
    rangeSections: AXE3_RANGE_SECTIONS as unknown as RangeSections,
    rosterFor: axe3RosterFor,
    enumLabelsFor: axe3EnumLabels,
    cabIrs: () => AXE3_CAB_IRS as unknown as Record<string, string[]>, // factory banks bundled (III editor cache, fw 32.6 era); USER banks read live
    // the III effect-id table (FORGEFX-45): every family's first effect id, the six `roster` ids served read-only
    familyForEffectId: eidFamily(AXE3_FAMILY_BY_EFFECT_ID as Record<number, string>),
    blockMapFor: axe3RosterEntry,
    layoutFor: layoutFrom(AXE3_LAYOUTS as unknown as DeviceEditorLayouts, {}, { graphKeys: true, device: 'axe-fx-iii', editorGeometry: AXE3_EDITOR_GEOMETRY }),
    editorLayouts: AXE3_LAYOUTS as unknown as DeviceEditorLayouts,
    editorGeometry: AXE3_EDITOR_GEOMETRY,
    catalogFirmware: AXE3_CATALOG_BASELINE.firmware,
    fcModel: AXE3_FC_MODEL,
    modModel: AXE3_MOD_MODEL,
    monitorParams: AXE3_MONITOR_PARAMS
  },
  0x11: {
    model: 0x11, key: 'fm3', name: 'FM3', rows: 4, cols: 12,
    // FM3 = ONE amp / ONE cab / ONE reverb / ONE delay-family-pitch etc. (its DSP is ~1/5 the III).
    defaultInstances: 1,
    instanceLimits: { input: 2, output: 2, drive: 2, comp: 2, geq: 2, peq: 2, filter: 4, volume: 2, gate: 2, mixer: 4, multiplexer: 2, chorus: 2, flanger: 2, phaser: 2, rotary: 2, tremolo: 2, wah: 2, formant: 2, enhancer: 2, resonator: 2, delay: 2, multitap: 2, send: 2, return: 2 },
    params: FM3_PARAMS_BY_FAMILY as unknown as ParamsByFamily,
    ranges: FM3_RANGES as unknown as Ranges,
    rangeSections: FM3_RANGE_SECTIONS as unknown as RangeSections,
    rosterFor: fm3RosterFor, // device-true names + manufacturer + basedOn (from fractal-midi FM3_ROSTERS)
    enumLabelsFor: fm3EnumLabels,
    cabIrs: () => fm3CabIrs, // device-true IR names per bank (fractal-midi FM3_CAB_IRS)
    familyForEffectId: eidFamily(FM3_FAMILY_BY_EFFECT_ID as Record<number, string>),
    layoutFor: layoutFrom(FM3_LAYOUTS as unknown as DeviceEditorLayouts, {}, { graphKeys: true, device: 'fm3', editorGeometry: FM3_EDITOR_GEOMETRY }),
    editorLayouts: FM3_LAYOUTS as unknown as DeviceEditorLayouts,
    editorGeometry: FM3_EDITOR_GEOMETRY,
    catalogFirmware: FM3_CATALOG_BASELINE.firmware,
    fcModel: FM3_FC_MODEL,
    modModel: FM3_MOD_MODEL,
    monitorParams: FM3_MONITOR_PARAMS,
    sceneChannelWriteMode: 'fm3-edit-fn01'
  },
  0x12: {
    model: 0x12, key: 'fm9', name: 'FM9', rows: 6, cols: 14,
    defaultInstances: 1,
    instanceLimits: { amp: 2, cab: 2, drive: 3, comp: 2, multicomp: 2, geq: 4, peq: 4, filter: 4, volume: 4, gate: 4, mixer: 4, multiplexer: 2, input: 4, output: 3, chorus: 2, flanger: 2, phaser: 2, rotary: 2, tremolo: 2, wah: 2, formant: 2, enhancer: 2, resonator: 2, reverb: 2, delay: 2, multitap: 2, megatap: 2, tentap: 2, send: 2, return: 2 },
    params: fm9Params,
    ranges: FM9_RANGES as unknown as Ranges,
    rangeSections: FM9_RANGE_SECTIONS as unknown as RangeSections,
    rosterFor: fm9RosterFor,
    enumLabelsFor: fm9EnumLabels,
    cabIrs: () => FM9_CAB_IRS as unknown as Record<string, string[]>, // factory banks bundled (FM9-Edit cache 76p0); USER banks read live
    familyForEffectId: eidFamily(FM9_FAMILY_BY_EFFECT_ID as Record<number, string>),
    layoutFor: layoutFrom(FM9_LAYOUTS as unknown as DeviceEditorLayouts, {}, { graphKeys: true, device: 'fm9', editorGeometry: FM9_EDITOR_GEOMETRY }),
    editorLayouts: FM9_LAYOUTS as unknown as DeviceEditorLayouts,
    editorGeometry: FM9_EDITOR_GEOMETRY,
    catalogFirmware: FM9_CATALOG_BASELINE.firmware,
    fcModel: FM9_FC_MODEL,
    modModel: FM9_MOD_MODEL,
    monitorParams: FM9_MONITOR_PARAMS
  }
};

export const DEFAULT_PROFILE: DeviceProfile = PROFILES[0x11]!;
export const profileForModel = (model: number): DeviceProfile => PROFILES[model] ?? DEFAULT_PROFILE;
export const profileForKey = (key: string): DeviceProfile | undefined => Object.values(PROFILES).find((p) => p.key === key);

/**
 * Is a persisted device-cache profile byte-exact device data (decoded from an editor `.cache`), as
 * opposed to a live-walk reconstruction? The vocabulary of `meta.source` as it is actually persisted
 * in `deviceCaches`:
 *   • 'editor-cache' — an editor-cache import (services/editorCacheImport.ts), byte-exact;
 *   • 'live'         — an on-device walk (services/deviceCache.ts, the codec's own value), heuristic;
 *   • 'cloud'        — a pulled profile (services/cloudProfiles.ts); the build kind it was published
 *                      from rides in `meta.origin` ('bytes' | 'live', normalised on publish), so it is
 *                      byte-exact only when that origin is a byte source;
 *   • 'axisdefs'     — a profile imported from a definitions file; like 'cloud', the class of its best
 *                      source rides in `meta.origin`;
 *   • 'bytes'        — the codec's raw byte-source value (never persisted as-is by ForgeFX, but it is
 *                      what a cloud profile's `origin` carries).
 * A merged (format-2) doc carries the class of its best-ranked source the same way (an editor-cache source
 * outranks every live one). Anything else, including a missing source (GET /device/cache reports that as
 * 'live' too), counts as NOT byte-exact: unknown provenance gets the cautious live-walk treatment in
 * runtimeProfileFrom.
 */
export function isByteExactProfile(meta: { source?: unknown; origin?: unknown } | undefined): boolean {
  const isByteKind = (v: unknown) => v === 'editor-cache' || v === 'bytes';
  if (!meta) return false;
  return meta.source === 'cloud' || meta.source === 'axisdefs' ? isByteKind(meta.origin) : isByteKind(meta.source);
}

// ── catalog reference for the section-assignment cross-check ─────────────────────────────────────────
/** The row and label tables the cross-check compares a runtime profile against. */
type CatalogTables = {
  readonly ranges: Readonly<Record<string, Readonly<Record<number, CodecRangeDef>>>>;
  readonly enumOverrides: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
};

/** The codec's own catalog tables per bundled profile: what the on-device rows of that device were
 *  mined into, without the rows ForgeFX synthesises on top (the III's inline-bound rows have no
 *  typecode, so they cannot be told apart by shape). */
const CATALOG_TABLES = new WeakMap<DeviceProfile, CatalogTables>([
  [PROFILES[0x10]!, { ranges: AXE3_DEVICE_RANGES, enumOverrides: AXE3_ENUM_OVERRIDES }],
  [PROFILES[0x11]!, { ranges: FM3_RANGES, enumOverrides: FM3_ENUM_OVERRIDES }],
  [PROFILES[0x12]!, { ranges: FM9_RANGES, enumOverrides: FM9_ENUM_OVERRIDES }],
]);
const DERIVED_CATALOG_TABLES = new WeakMap<DeviceProfile, CatalogTables>();

/** The reference tables of a static profile: the codec's catalog tables for a bundled profile, else (a
 *  hand-built profile) its own rows without the synthetic ones, with the labels `enumLabelsFor` serves. */
function catalogTablesOf(staticProfile: DeviceProfile): CatalogTables {
  const bundled = CATALOG_TABLES.get(staticProfile);
  if (bundled) return bundled;
  let derived = DERIVED_CATALOG_TABLES.get(staticProfile);
  if (!derived) {
    const ranges: Record<string, Record<number, RangeDef>> = {};
    const enumOverrides: Record<string, Record<string, readonly string[]>> = {};
    for (const [fam, rows] of Object.entries(staticProfile.ranges)) {
      const famRows: Record<number, RangeDef> = {};
      const famLabels: Record<string, readonly string[]> = {};
      for (const [pidStr, row] of Object.entries(rows)) {
        if (row.synthetic) continue;
        famRows[Number(pidStr)] = row;
        const labels = staticProfile.enumLabelsFor(fam, Number(pidStr));
        if (labels?.length) famLabels[pidStr] = labels;
      }
      ranges[fam] = famRows;
      enumOverrides[fam] = famLabels;
    }
    derived = { ranges, enumOverrides };
    DERIVED_CATALOG_TABLES.set(staticProfile, derived);
  }
  return derived;
}

/** Families of a built profile whose rows match another family's catalog rows clearly better than their
 *  own (`familyAssignmentSuspects`). A synthetic key (`section:<tag>` / `block:<eid>` of a profile document)
 *  has no catalog rows of its own and is never listed. A malformed document must never fail the profile swap,
 *  so a throw counts as "no suspects". */
function suspectFamiliesOf(built: BuiltCache, staticProfile: DeviceProfile): string[] {
  try {
    return familyAssignmentSuspects(
      { ranges: built.ranges ?? {}, enumOverrides: built.enumOverrides ?? {} },
      catalogTablesOf(staticProfile.staticBase ?? staticProfile),
    ).filter((f) => !isSyntheticFamilyKey(f));
  } catch {
    return [];
  }
}

const profileSourceOf = (src: unknown): ProfileSource =>
  src === 'editor-cache' || src === 'bytes' ? 'editor-cache' : src === 'live' ? 'live' : src === 'cloud' ? 'cloud' : src === 'axisdefs' ? 'axisdefs' : 'unknown';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Per family: are its rows byte-exact device data? For a profile document (`meta.format: 2`) with provenance, the
 * source that provides the family's existence facts (`provenance.existence[family]` → that source's kind, from the
 * raw sources or `meta.sources`) decides: byte-exact only when it is an editor-cache source (any origin, like
 * `isByteExactProfile` counts cloud bytes). A merged doc whose best source is an editor cache can still hold
 * families only a live walk found — they keep the live-walk guards. A family the provenance does not name, a
 * source it cannot resolve, and every family of a legacy (format-1) document: the document-level
 * `isByteExactProfile(meta)`. Never throws.
 */
export function familyByteExactness(built: BuiltCache): (family: string) => boolean {
  const docLevel = isByteExactProfile(built.meta);
  const doc = built as unknown as { meta?: { format?: unknown; sources?: unknown }; raw?: { sources?: unknown }; provenance?: { existence?: unknown } };
  const existence = doc.meta?.format === 2 && isRecord(doc.provenance) && isRecord(doc.provenance.existence) ? doc.provenance.existence : null;
  if (!existence) return () => docLevel;
  const kinds = new Map<string, string>();
  for (const list of [doc.meta?.sources, isRecord(doc.raw) ? doc.raw.sources : undefined]) {
    if (!Array.isArray(list)) continue;
    for (const s of list) if (isRecord(s) && typeof s.id === 'string' && typeof s.kind === 'string' && !kinds.has(s.id)) kinds.set(s.id, s.kind);
  }
  return (family: string) => {
    const winner = existence[family];
    const kind = typeof winner === 'string' ? kinds.get(winner) : undefined;
    return kind === undefined ? docLevel : kind === 'editor-cache';
  };
}

/** Effect ids of a profile document's persisted block-map entries with confidence `confirmed` (empty when it has
 *  none, or no block map at all — a legacy document). Never throws. */
function confirmedBlocksOf(built: BuiltCache): ReadonlySet<number> {
  const out = new Set<number>();
  for (const e of blockMapOf(built)) if (e.confidence === 'confirmed') out.add(e.eid);
  return out;
}

/** A profile document's persisted block-map entries that are well-formed (integer eid, string confidence, key a
 *  string or null, evidence an array), first entry per eid. Empty for a legacy document. Never throws. */
function blockMapOf(built: BuiltCache): BlockMapEntry[] {
  const map = (built as unknown as { blockMap?: unknown }).blockMap;
  const out: BlockMapEntry[] = [];
  const seen = new Set<number>();
  if (!Array.isArray(map)) return out;
  for (const e of map) {
    if (!isRecord(e) || !Number.isInteger(e.eid) || typeof e.confidence !== 'string' || seen.has(e.eid as number)) continue;
    if (!(e.key === null || typeof e.key === 'string') || !Array.isArray(e.evidence)) continue;
    seen.add(e.eid as number);
    out.push({
      eid: e.eid as number, key: e.key as string | null, sectionTag: Number.isInteger(e.sectionTag) ? (e.sectionTag as number) : null,
      confidence: e.confidence as BlockMapEntry['confidence'], evidence: (e.evidence as unknown[]).filter((x): x is BlockMapEntry['evidence'][number] => typeof x === 'string'),
      ...(isRecord(e.compared) ? { compared: e.compared as BlockMapEntry['compared'] } : {}),
      ...(Array.isArray(e.candidates) ? { candidates: (e.candidates as unknown[]).filter((t): t is number => Number.isInteger(t)) } : {}),
      channels: typeof e.channels === 'boolean' ? e.channels : null
    });
  }
  return out;
}

/** A profile document's editor-cache sections (`sections` entries with `space: 'section'` and the fields the runtime
 *  shape match reads). Empty for a legacy document. Never throws. */
function byteSectionsOf(built: BuiltCache): DerivedSection[] {
  const list = (built as unknown as { sections?: unknown }).sections;
  if (!Array.isArray(list)) return [];
  return list.filter((s): s is DerivedSection =>
    isRecord(s) && s.space === 'section' && Number.isInteger(s.tag) && typeof s.key === 'string' && (s.family === null || typeof s.family === 'string')
    && typeof s.role === 'string' && typeof s.stride === 'number');
}

/**
 * Overlay a device-cache-derived `BuiltCache` (from the on-connect self-describe walk) onto a static
 * gen-3 profile: DEVICE data wins where the cache has it, the static profile supplies everything else.
 *   • rosterFor — the family's device-true model list from `built.rosters` (keyed by catalog family,
 *     mapped from slug via SLUG_FAMILY), with the STATIC roster's manufacturer/basedOn LINEAGE
 *     overlaid by value (the cache carries names only); families the walk didn't map fall back to static.
 *   • enumLabelsFor — `built.enumOverrides` first, else static.
 *   • ranges / rangeSections — the cache's per-family entries merged OVER the static ones. A family whose
 *     rows are not byte-exact (`familyByteExactness`: a live walk, a cloud profile that came from one,
 *     unknown provenance — per family in a merged profile document, where a live source can provide
 *     families the editor cache lacks) is the exception: it never re-classifies the kind of a catalog-known
 *     param, never overwrites a catalog range with a placeholder row (min === max), and never shrinks a
 *     catalog stride (see the comments in the body).
 *   • cabIrs — the cache's banks when non-empty, else static.
 *   • a family whose cache rows match another family's catalog rows clearly better than their own (a
 *     section assigned to the wrong family, see `familyAssignmentSuspects`) is left out of the merge
 *     altogether: ranges, labels, section and roster stay static. It is listed in `profileFacts`.
 *   • familyForEffectId / blockMapFor — the block-map overlay of a profile document: an effect id the static tables
 *     do not place and the document's block map binds `confirmed` resolves to the entry's key (when the merged rows
 *     carry it); `blockMapFor` hands out the static roster-only entries first, then the document's entry of such an
 *     effect id. How each is served (read-only or writable): drivers/blockMapState.ts.
 * The model byte, grid dims, instanceLimits, params, layouts, FC/Mod/monitor models, and write mode
 * all stay from the static profile (the walk doesn't recover them). `profileFacts` records the
 * provenance and which rows the merge took; `staticBase` the profile this one was layered over.
 * Pure (apart from one log line for suspect families) — returns a fresh profile.
 */
export function runtimeProfileFrom(built: BuiltCache, staticProfile: DeviceProfile): DeviceProfile {
  const builtRosters = built.rosters ?? {};
  const builtEnums = built.enumOverrides ?? {};
  const builtCabIrs = built.cabIrs ?? {};

  // Provenance decides how far the cache may override the static tables. Byte-exact rows (an editor cache
  // import, or a cloud profile that was published from one) are exact device data for their firmware,
  // possibly newer than the static catalog, so they always win. Everything else is treated as a live-walk
  // reconstruction (a heuristic), including a cloud profile that came from a walk and a profile of unknown
  // provenance. Decided PER FAMILY (`familyByteExactness`): a merged profile document can hold families only
  // a live walk provides next to the editor cache's.
  const byteFamily = familyByteExactness(built);
  const docByteExact = isByteExactProfile(built.meta);

  const suspectFamilies = suspectFamiliesOf(built, staticProfile);
  const suspects = new Set(suspectFamilies);
  if (suspectFamilies.length > 0) {
    console.warn(`[forgefx] device profile: the cache sections of ${suspectFamilies.join(', ')} match other families' catalog rows better than their own; keeping the bundled definitions for them`);
  }

  // ranges: static per-family maps, then the cache's rows merged over them (device-true wins).
  // One exception, for a live-walk profile only: its enum/float split is a numeric heuristic (integral
  // bounds, step/scale shape, gated on a label probe) and is not reliable in either direction, so a
  // live row must not re-classify a pid the static catalog already classifies. The static row is
  // kept and only gains the walk's device-true unit. A live row still wins for a pid the catalog
  // lacks, and when it agrees on the kind (it then refines the display range).
  // The other live-walk exception: a PLACEHOLDER row (displayMin === displayMax, typically 0..0: an
  // unused slot, or a gap id no source knows) carries no range, so it never replaces a catalog row and
  // is not added for a pid the catalog lacks. A byte-exact profile keeps its placeholders as they are:
  // for its firmware an all-zero row says the slot is unused, which is device-true (and it is excluded
  // from the knob/enum lists by its empty range).
  const mergedRanges: Ranges = {};
  const appliedRows: Record<string, Set<number>> = {};
  for (const [fam, rows] of Object.entries(staticProfile.ranges)) mergedRanges[fam] = { ...rows };
  for (const [fam, rows] of Object.entries(built.ranges ?? {})) {
    if (suspects.has(fam)) continue;
    const live = !byteFamily(fam);
    const dst = (mergedRanges[fam] ??= {});
    for (const [pidStr, row] of Object.entries(rows)) {
      const pid = Number(pidStr);
      const stat = dst[pid];
      if (live) {
        if (row.displayMin === row.displayMax) continue; // placeholder: no information, keep what we have
        if (stat && stat.kind !== row.kind) {
          if (row.unit) dst[pid] = { ...stat, unit: row.unit };
          continue;
        }
      }
      dst[pid] = row;
      (appliedRows[fam] ??= new Set()).add(pid);
    }
  }

  // rangeSections: same static-then-cache merge (per family). The stride is the other live-walk
  // exception: it is the number of records the walk managed to collect (placeholder slots and filler
  // rows are dropped), so it is a lower bound on the section's width and must not shrink a catalog
  // stride. A byte-exact profile carries every slot and wins outright, which is also what corrects a
  // catalog stride that does not match the connected firmware. Either way the stride is only a
  // hint: #channelSlice validates it against the reply's itemCount before slicing a channel.
  const mergedSections: RangeSections = { ...staticProfile.rangeSections };
  for (const [fam, meta] of Object.entries(built.rangeSections ?? {})) {
    if (suspects.has(fam)) continue;
    const cached = meta as unknown as RangeSections[string];
    const stat = mergedSections[fam];
    mergedSections[fam] = !byteFamily(fam) && stat ? { ...cached, stride: Math.max(stat.stride, cached.stride) } : cached;
  }

  // Block-map overlay: an effect id the static tables do not place and the document's block map binds `confirmed`
  // resolves to the entry's key — when the merged rows have that key (a key without rows describes nothing). The
  // static tables win for every effect id they place (the codec never maps one of those); the hidden family of the
  // development hook is never a key.
  const mapEntries = blockMapOf(built);
  const mapByEid = new Map(mapEntries.map((e) => [e.eid, e] as const));
  const overlay = new Map<number, string>();
  for (const e of mapEntries) {
    if (e.confidence === 'confirmed' && e.key !== null && mergedRanges[e.key] !== undefined && unlessHidden(e.key) !== undefined) overlay.set(e.eid, e.key);
  }

  const profileFacts: ProfileFacts = {
    source: profileSourceOf(built.meta?.source),
    byteExact: docByteExact,
    isByteExactFamily: byteFamily,
    confirmedBlocks: confirmedBlocksOf(built),
    byteSections: byteSectionsOf(built),
    firmware: typeof built.firmware === 'string' ? built.firmware : null,
    ranges: built.ranges ?? {},
    enumLabels: builtEnums,
    appliedRows,
    suspectFamilies,
  };

  return {
    ...staticProfile,
    ranges: mergedRanges,
    rangeSections: mergedSections,
    profileFacts,
    staticBase: staticProfile.staticBase ?? staticProfile,
    familyForEffectId(eid: number): string | undefined {
      return staticProfile.familyForEffectId(eid) ?? overlay.get(eid);
    },
    blockMapFor(eid: number): BlockMapEntry | undefined {
      const fixed = staticProfile.blockMapFor?.(eid);
      if (fixed) return fixed;
      return staticProfile.familyForEffectId(eid) === undefined ? mapByEid.get(eid) : undefined;
    },
    rosterFor(slug: string): TypeModel[] {
      const fam = SLUG_FAMILY[slug.toLowerCase()];
      const cacheRoster = fam && !suspects.has(fam) ? builtRosters[fam] : undefined;
      if (!cacheRoster?.length) return staticProfile.rosterFor(slug); // walk didn't map this family → static
      const byValue = new Map(staticProfile.rosterFor(slug).map((t) => [t.value, t]));
      return cacheRoster.map((t) => {
        const s = byValue.get(t.value);
        return { value: t.value, name: t.name, manufacturer: t.manufacturer ?? s?.manufacturer ?? null, basedOn: t.basedOn ?? s?.basedOn ?? null };
      });
    },
    enumLabelsFor(family: string, paramId: number): string[] | undefined {
      return (suspects.has(family) ? undefined : builtEnums[family]?.[String(paramId)]) ?? staticProfile.enumLabelsFor(family, paramId);
    },
    cabIrs(): Record<string, string[]> {
      return Object.keys(builtCabIrs).length > 0 ? builtCabIrs : staticProfile.cabIrs();
    }
  };
}

// ── param selectors and layout evidence ──────────────────────────────────────────────────────────────

/** The family's user-facing type (model) selector: `<F>_MODEL` where it exists, else `<F>_TYPE`, by exact
 *  name. Families with neither (CABINET, PLEX, MULTITAP, CONTROLLERS, GLOBAL, …) have none: a param that
 *  merely ends in TYPE (`CABINET_PRETYPE`, `CONTROLLERS_LFO1TYPE`) is an ordinary selector. */
export function typeSelectorPid(p: DeviceProfile, family: string): number | undefined {
  return modelSelectorPid(p.params, family);
}

/** The param whose value picks the layout variant of a family's block: the type selector, else
 *  `<F>_BASETYPE` (PLEX, MULTITAP), else `<F>_MODE` (CABINET: Legacy / DynaCab), by exact name. */
export function variantSelectorPid(p: DeviceProfile, family: string): number | undefined {
  const named = (name: string) => p.params[family]?.find((d) => d.name === name)?.paramId;
  return typeSelectorPid(p, family) ?? named(`${family}_BASETYPE`) ?? named(`${family}_MODE`);
}

/** `FAMILY.NAME` of every param that is a selector ('enum' unit) on ANY gen-3 device's static catalog.
 *  The same param can carry a confirmed unit on one device and 'unverified' on another (TENTAP_DECAYSTYLE
 *  is a 2-way selector on the Axe-Fx III). Consulted only where this device's catalog unit proves nothing. */
let enumElsewhere: Set<string> | undefined;
export function isEnumOnAnyDevice(family: string, name: string): boolean {
  if (!enumElsewhere) {
    enumElsewhere = new Set();
    for (const prof of Object.values(PROFILES)) {
      for (const [fam, list] of Object.entries(prof.params)) for (const q of list) if (q.unit === 'enum') enumElsewhere.add(`${fam}.${q.name}`);
    }
  }
  return enumElsewhere.has(`${family}.${name}`);
}

// How strongly a widget kind counts as evidence when several controls of the editor name the same param:
// the selector kinds win (they decide how a float row is served), then any other input widget, then a knob;
// the kinds that only display something (a readout, a meter, a label, a graph, a button) come last.
const DISPLAY_ONLY_WIDGETS: ReadonlySet<EditorWidgetKind> = new Set(['readout', 'meter', 'label', 'graph', 'button', 'spacer']);
const widgetRank = (w: EditorWidgetKind): number => (w === 'dropdown' ? 4 : w === 'toggle' ? 3 : w === 'knob' ? 1 : DISPLAY_ONLY_WIDGETS.has(w) ? 0 : 2);
const NO_WIDGETS: ReadonlyMap<number, EditorWidgetKind> = new Map();
const layoutWidgetCache = new WeakMap<DeviceEditorLayouts, ReadonlyMap<string, ReadonlyMap<number, EditorWidgetKind>>>();

function buildLayoutWidgetIndex(layouts: DeviceEditorLayouts): ReadonlyMap<string, ReadonlyMap<number, EditorWidgetKind>> {
  const byFamily = new Map<string, Map<number, EditorWidgetKind>>();
  for (const block of Object.values(layouts)) {
    for (const variant of block.variants) for (const page of variant.pages) for (const row of page.rows) for (const c of row.controls) {
      // the param a control belongs to is the one its cross-block reference names, else the layout's own
      let owner = block.family;
      let pid = c.paramId;
      if (c.crossBlock) {
        if (!c.crossBlock.family) continue; // a reference that did not resolve names no param of ours
        owner = c.crossBlock.family;
        pid = c.crossBlock.paramId ?? c.paramId;
      }
      if (pid == null || pid > 0x3fff) continue; // pseudo ids (button / picker / label slots) are no wire params
      let m = byFamily.get(owner);
      if (!m) byFamily.set(owner, (m = new Map()));
      const prev = m.get(pid);
      if (prev === undefined || widgetRank(c.widget) > widgetRank(prev)) m.set(pid, c.widget);
    }
  }
  return byFamily;
}

/** Which widget the editor draws for each parameter id of a family (pid → widget kind), read from the
 *  device's editor layouts: every variant, page, row and control. Evidence for how a parameter whose row
 *  alone does not settle it should be shown. Pseudo ids (≥ 0xff00) are not indexed. Where controls
 *  disagree the stronger evidence wins: dropdown, toggle, any other input widget, knob, then the kinds that
 *  only display something. Memoised per layouts object. */
export function layoutWidgetIndex(p: DeviceProfile, family: string): ReadonlyMap<number, EditorWidgetKind> {
  const layouts = p.editorLayouts;
  if (!layouts) return NO_WIDGETS;
  let idx = layoutWidgetCache.get(layouts);
  if (!idx) layoutWidgetCache.set(layouts, (idx = buildLayoutWidgetIndex(layouts)));
  return idx.get(family) ?? NO_WIDGETS;
}

const EMPTY_NAMES: ReadonlySet<string> = new Set();
const layoutKnownCache = new WeakMap<DeviceEditorLayouts, ReadonlyMap<string, ReadonlySet<string>>>();

/** A layout button symbol `<F>_BTN_<X><n>` and the served param `<F>_<X><n>` it presses (`CABINET_BTN_MUTE1` →
 *  `CABINET_MUTE1`). The button's own `paramId` is an editor pseudo id and stays as it is. */
export const BUTTON_SYMBOL = /^([A-Z0-9]+)_BTN_([A-Z]+\d*)$/;

/** The catalog name a layout control names in family `family`: the editor's button symbol
 *  (`<F>_BTN_<X><n>`) presses its base param (`<F>_<X><n>`); a cross-block reference names a param of its
 *  referenced family only (null for another family); everything else names its own `paramName`. */
export function ownLayoutParamName(c: EditorLayoutControl, family: string): string | null {
  if (c.crossBlock) return c.crossBlock.family === family ? c.crossBlock.paramName : null;
  const button = BUTTON_SYMBOL.exec(c.paramName ?? '');
  return button ? `${button[1]}_${button[2]}` : c.paramName;
}

function buildLayoutKnownParamNames(layouts: DeviceEditorLayouts): ReadonlyMap<string, ReadonlySet<string>> {
  const byFamily = new Map<string, Set<string>>();
  for (const block of Object.values(layouts)) {
    let names = byFamily.get(block.family);
    if (!names) byFamily.set(block.family, (names = new Set()));
    const add = (c: EditorLayoutControl) => {
      const name = ownLayoutParamName(c, block.family);
      if (name) names!.add(name);
    };
    for (const variant of block.variants) for (const page of variant.pages) {
      for (const row of page.rows) for (const c of row.controls) add(c);
      for (const c of page.pageControls ?? []) add(c);
    }
  }
  return byFamily;
}

/** Every param name the family's editor layouts name, over ALL variants (rows and page-level controls), by
 *  the name each control owns in that family (see ownLayoutParamName). Memoised per layouts object. */
export function layoutKnownParamNames(p: DeviceProfile, family: string): ReadonlySet<string> {
  const layouts = p.editorLayouts;
  if (!layouts) return EMPTY_NAMES;
  let idx = layoutKnownCache.get(layouts);
  if (!idx) layoutKnownCache.set(layouts, (idx = buildLayoutKnownParamNames(layouts)));
  return idx.get(family) ?? EMPTY_NAMES;
}
