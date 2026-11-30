// WP10 Stage 3b: dump real /params-shaped responses WITH WP10 source geometry (`?geometry=1`) to
// test/fixtures/source-layout/. The unit is mocked (status 0x13 + bulk 0x1F), so the dump needs no hardware.
// The Axis e2e/render work consumes the committed files; test/drivers/source-layout-fixtures.test.ts re-dumps
// every case in memory and fails on drift.
//
// REGENERATION: codec/catalog changes require `npm run fixtures:layouts` (the committed files are compared
// byte-for-byte by the drift test). Only regenerate deliberately and review which cases changed.
//
// Usage (from server/):
//   npm run fixtures:layouts                 write the fixtures
//   npm run fixtures:layouts -- --check      compare only (exit 1 on drift)
//   npm run fixtures:layouts -- --copy-to <dir>   also copy the generated files to <dir> (feeds Axis)
//
// Output is deterministic: keys sorted recursively, `_meta` first, no paths and no timestamps.
import '../test/helpers/env.js'; // MUST stay first — isolates the connection override / data dir
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { am4LayoutFor, profileForModel, SLUG_FAMILY, type DeviceProfile } from '../src/devices.js';
import type { BlockParamsDTO } from '../src/drivers/types.js';
import { eidOfSlug, mockBlockDevice } from '../test/helpers/blockRead.js';
import { EDITOR_GEOMETRY_RESOLVER, EDITOR_GEOMETRY_SCHEMA } from 'forgefx-midi/gen3/fm3';
import { VERSION as CODEC_VERSION } from 'forgefx-midi';

export type FixtureDevice = 'fm3' | 'fm9' | 'axe-fx-iii' | 'am4';

export interface LayoutFixtureCase {
  /** Path under test/fixtures/source-layout, without `.json`. */
  case: string;
  device: FixtureDevice;
  /** The gen-3 model byte; absent on the AM4. */
  model?: number;
  slug: string;
  /** Catalog parameters to set before the read (name → wire value). */
  params?: Record<string, number>;
  firmware: { major: number; minor: number } | null;
}

export interface LayoutFixtureMeta {
  codecVersion: string;
  familyRevision: string | null;
  schema: number;
  resolver: number;
  case: string;
  firmware: { major: number; minor: number } | null;
}

/** The committed cases (plan §5 Stage 3b). Every expected value comes from the codec's own catalog; the
 *  mocked body only carries selector values, so the served values are synthetic and deterministic. */
export const FIXTURE_CASES: readonly LayoutFixtureCase[] = [
  // FM3 — the re-extracted editor geometry at fw 12.00
  { case: 'fm3/distort-amp-ideal-fw12', device: 'fm3', model: 0x11, slug: 'amp', params: { DISTORT_TYPE: 0, DISTORT_EQTYPE: 0 }, firmware: { major: 12, minor: 0 } },
  { case: 'fm3/distort-amp-eq-alternate-fw12', device: 'fm3', model: 0x11, slug: 'amp', params: { DISTORT_TYPE: 0, DISTORT_EQTYPE: 1 }, firmware: { major: 12, minor: 0 } },
  { case: 'fm3/peq', device: 'fm3', model: 0x11, slug: 'peq', firmware: { major: 12, minor: 0 } },
  { case: 'fm3/geq', device: 'fm3', model: 0x11, slug: 'geq', firmware: { major: 12, minor: 0 } },
  { case: 'fm3/cabinet-legacy-fw12', device: 'fm3', model: 0x11, slug: 'cab', params: { CABINET_MODE: 0 }, firmware: { major: 12, minor: 0 } },
  { case: 'fm3/cabinet-dynacab-fw12', device: 'fm3', model: 0x11, slug: 'cab', params: { CABINET_MODE: 1 }, firmware: { major: 12, minor: 0 } },
  { case: 'fm3/reverb', device: 'fm3', model: 0x11, slug: 'reverb', firmware: { major: 12, minor: 0 } },
  { case: 'fm3/pitch-whammy-fw12', device: 'fm3', model: 0x11, slug: 'pitch', params: { PITCH_TYPE: 9 }, firmware: { major: 12, minor: 0 } },
  { case: 'fm3/delay-variant-fw12', device: 'fm3', model: 0x11, slug: 'delay', params: { DELAY_TYPE: 0 }, firmware: { major: 12, minor: 0 } },
  // the visibleIf pair: the Align page's two graph slots switch on CABINET_ZOOM. Zoom is a 0..1 display-range
  // float row served as a 2-option enum: raw 1/2 decode to ordinal 0, raw 32767/65534 decode to 1.
  { case: 'fm3/cabinet-align-zoom-fw12', device: 'fm3', model: 0x11, slug: 'cab', params: { CABINET_MODE: 0, CABINET_ZOOM: 65534 }, firmware: { major: 12, minor: 0 } },
  // FM9 / Axe-Fx III — no running firmware: the newest editor layout is served
  { case: 'fm9/distort', device: 'fm9', model: 0x12, slug: 'amp', params: { DISTORT_TYPE: 0, DISTORT_EQTYPE: 0 }, firmware: null },
  { case: 'fm9/reverb', device: 'fm9', model: 0x12, slug: 'reverb', firmware: null },
  { case: 'axe-fx-iii/distort', device: 'axe-fx-iii', model: 0x10, slug: 'amp', params: { DISTORT_TYPE: 0, DISTORT_EQTYPE: 0 }, firmware: null },
  { case: 'axe-fx-iii/chorus', device: 'axe-fx-iii', model: 0x10, slug: 'chorus', firmware: null },
  // AM4 ships no editor geometry: the layout alone, in the same /params shape
  { case: 'am4/amp', device: 'am4', slug: 'amp', firmware: null }
];

export const FIXTURE_ROOT = fileURLToPath(new URL('../test/fixtures/source-layout/', import.meta.url));

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Recursively sort object keys, preserving array order. */
const sortKeys = (v: Json): Json =>
  Array.isArray(v) ? v.map(sortKeys)
    : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k]!)]))
      : v;

/** The fixture text for one response: `_meta` first (its field order is the documented one), then the
 *  response with sorted keys, two-space indented, one trailing newline. */
export function fixtureText(meta: LayoutFixtureMeta, response: BlockParamsDTO): string {
  const doc = { _meta: meta, ...(sortKeys(JSON.parse(JSON.stringify(response)) as Json) as Record<string, Json>) };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The fixture text with every `codecVersion` stamp masked, for the drift checks. The stamp is build metadata,
 *  not served geometry: a tag build stamps the pinned codec with its release version, while a committed fixture
 *  carries whatever version the dumping checkout had. The written fixtures keep the real stamp. */
export const maskCodecVersion = (text: string): string => text.replace(/("codecVersion": )"[^"]*"/g, '$1"<codec>"');

const paramId = (profile: DeviceProfile, family: string, name: string): number => {
  const p = profile.params[family]?.find((x) => x.name === name);
  if (!p) throw new Error(`${profile.model.toString(16)}: no ${family}.${name}`);
  return p.paramId;
};

/** The mocked body of one gen-3 case: one channel stride, all zero, the case's selector values set. */
function gen3Body(c: LayoutFixtureCase): { profile: DeviceProfile; values: number[] } {
  const profile = profileForModel(c.model!);
  const family = SLUG_FAMILY[c.slug];
  if (!family) throw new Error(`no catalog family for slug '${c.slug}'`);
  const stride = profile.rangeSections[family]?.stride;
  if (!stride) throw new Error(`no range stride for ${family}`);
  const values = new Array<number>(stride).fill(0);
  for (const [name, value] of Object.entries(c.params ?? {})) values[paramId(profile, family, name)] = value;
  return { profile, values };
}

/** Re-dump one case in memory. */
export async function dumpCase(c: LayoutFixtureCase): Promise<{ meta: LayoutFixtureMeta; response: BlockParamsDTO }> {
  if (c.device === 'am4') {
    const layout = am4LayoutFor('amp', 0, undefined, { major: 1, minor: 0 });
    if (!layout) throw new Error('AM4: no amp layout');
    const response: BlockParamsDTO = { block: 'Amp', slug: 'amp', page: 0, named: [], enums: [], type: null, layout };
    return {
      meta: {
        codecVersion: CODEC_VERSION,
        familyRevision: null, // AM4 ships no editor geometry, so there is no family layout digest
        schema: EDITOR_GEOMETRY_SCHEMA,
        resolver: EDITOR_GEOMETRY_RESOLVER,
        case: c.case,
        firmware: null
      },
      response
    };
  }
  const { profile, values } = gen3Body(c);
  const eid = eidOfSlug(c.slug);
  const { driver } = mockBlockDevice(profile, { [eid]: { values } }, { firmware: c.firmware });
  const response = (await driver.blockParams(eid, { geometry: true })) as BlockParamsDTO;
  const layout = response.layout;
  if (!layout?.source) throw new Error(`${c.case}: the geometry response carries no layout source`);
  return {
    meta: {
      codecVersion: layout.source.codecVersion,
      familyRevision: layout.source.revision,
      schema: layout.source.schema,
      resolver: EDITOR_GEOMETRY_RESOLVER,
      case: c.case,
      firmware: layout.selection?.firmware ?? null
    },
    response
  };
}

const fixturePath = (c: LayoutFixtureCase): string => join(FIXTURE_ROOT, `${c.case}.json`);

interface Options {
  check: boolean;
  copyTo: string | null;
}

function parseArgs(argv: string[]): Options {
  let check = false;
  let copyTo: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--check') check = true;
    else if (a === '--copy-to') {
      copyTo = argv[++i] ?? null;
      if (!copyTo) throw new Error('--copy-to needs a directory');
    } else throw new Error(`unknown argument '${a}'`);
  }
  return { check, copyTo };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  let drift = 0;
  let written = 0;
  for (const c of FIXTURE_CASES) {
    const { meta, response } = await dumpCase(c);
    const text = fixtureText(meta, response);
    const path = fixturePath(c);
    const rel = relative(FIXTURE_ROOT, path);
    if (!opts.check) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      written += 1;
    } else {
      if (!existsSync(path)) {
        console.error(`missing  ${rel}`);
        drift += 1;
        continue;
      }
      const committed = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
      if (maskCodecVersion(committed) !== maskCodecVersion(text)) {
        console.error(`drift    ${rel}`);
        drift += 1;
      }
    }
    if (opts.copyTo) {
      const target = join(resolve(opts.copyTo), c.device, `${c.case.slice(c.case.indexOf('/') + 1)}.json`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
  }
  if (opts.check) {
    if (drift > 0) throw new Error(`${drift} fixture(s) drifted (codec/catalog changes require \`npm run fixtures:layouts\`)`);
    console.log(`fixtures:layouts: ${FIXTURE_CASES.length} fixtures match`);
  } else {
    console.log(`fixtures:layouts: wrote ${written} fixtures${opts.copyTo ? ` and copied them to ${resolve(opts.copyTo)}` : ''}`);
  }
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
