// WP10 Stage 3b: drift check for test/fixtures/source-layout/**.json — the committed /params-shaped
// responses WITH source geometry (`?geometry=1`) that Axis renders from. Every case is re-dumped in memory
// on a mocked unit (status 0x13 + bulk 0x1F, NO hardware) and compared byte-for-byte, so a codec/catalog
// change that alters the served geometry fails here instead of silently reaching Axis. Codec/catalog changes
// require `npm run fixtures:layouts`. The `codecVersion` stamps are masked in the comparison: a tag build
// stamps the pinned codec with its release version, so the stamp is build metadata, not geometry.
//
// Also pins what the fixtures must look like: `_meta` stamped (no paths, no timestamps), the gen-3 cases
// carry page ids / ord / geo / oid / source / selection / revision, the AM4 case carries none of them, and
// every parameter a case SETS is really reflected in the dumped body (the enum value, the type value and/or
// `layout.selection.selectors`) — the mocked body carries raw wire values, which a display-range row may
// decode to another ordinal (CABINET_ZOOM: raw 65534 → 1).
import '../helpers/env.js'; // MUST stay first — isolates the connection override / data dir
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FIXTURE_CASES, FIXTURE_ROOT, dumpCase, fixtureText, maskCodecVersion, type LayoutFixtureMeta } from '../../scripts/dump-layout-fixtures.js';
import { profileForModel, SLUG_FAMILY } from '../../src/devices.js';
import type { BlockParamsDTO } from '../../src/drivers/types.js';
import { assert, assertEqual } from '../helpers/mock.js';

export const SOURCE_LAYOUT_FIXTURES_CASE_COUNT = FIXTURE_CASES.length;

const HEX16 = /^[0-9a-f]{16}$/;
const META_KEYS = ['codecVersion', 'familyRevision', 'schema', 'resolver', 'case', 'firmware'];

/** The decoded ordinal a case's raw wire value must show in the body. Only a display-range row (the cab
 *  Zoom's 0..1 float) decodes to a different ordinal than the raw value the mocked body carries. */
const DECODED_ORDINAL: Record<string, number> = { CABINET_ZOOM: 1 };

/** The controls of a page (rows first, then the page-level ones). */
const controlsOf = (page: NonNullable<BlockParamsDTO['layout']>['pages'][number]) =>
  [...page.rows.flatMap((r) => r.controls), ...(page.pageControls ?? [])];

/** Where two texts first differ, for a readable failure (the fixtures are large). */
function firstDifference(actual: string, expected: string): string {
  const a = actual.split('\n');
  const e = expected.split('\n');
  for (let i = 0; i < Math.max(a.length, e.length); i++) {
    if (a[i] !== e[i]) return `line ${i + 1}:\n  committed ${e[i]?.slice(0, 300) ?? '(end of file)'}\n  in-memory ${a[i]?.slice(0, 300) ?? '(end of file)'}`;
  }
  return 'no difference';
}

export async function runSourceLayoutFixturesTests(): Promise<void> {
  // ---- every committed fixture matches its in-memory dump -----------------------------------------
  {
    for (const c of FIXTURE_CASES) {
      const path = join(FIXTURE_ROOT, `${c.case}.json`);
      const rel = relative(FIXTURE_ROOT, path).replace(/\\/g, '/');
      assert(existsSync(path), `${rel}: fixture missing (run npm run fixtures:layouts)`);
      const committed = maskCodecVersion(readFileSync(path, 'utf8').replace(/\r\n/g, '\n'));
      const { meta, response } = await dumpCase(c);
      const text = maskCodecVersion(fixtureText(meta, response));
      if (committed !== text) throw new Error(`${rel}: the fixture differs from the in-memory dump (codec/catalog changes require \`npm run fixtures:layouts\`) at ${firstDifference(text, committed)}`);
      console.log(`  drivers/source-layout-fixtures: ${rel} — ${Math.round(Buffer.byteLength(committed) / 1024)} KiB`);
    }
  }

  // ---- the stamp, determinism and the geometry/lack of geometry the files promise -------------------
  {
    // The mask hides only the codec's own version stamp (the device editor's version is a served fact).
    assertEqual(
      maskCodecVersion('"codecVersion": "0.8.0",\n"editorVersion": "1.07.15"'),
      '"codecVersion": "<codec>",\n"editorVersion": "1.07.15"',
      'the drift mask covers the codec version stamp only'
    );
    const seen = new Set<string>();
    for (const c of FIXTURE_CASES) {
      const path = join(FIXTURE_ROOT, `${c.case}.json`);
      const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
      const doc = JSON.parse(text) as { _meta: LayoutFixtureMeta } & BlockParamsDTO;
      const meta = doc._meta;
      assertEqual(Object.keys(meta).join(','), META_KEYS.join(','), `${c.case}: the _meta key order`);
      assertEqual(meta.case, c.case, `${c.case}: _meta.case`);
      assertEqual(JSON.stringify(meta.firmware), JSON.stringify(c.firmware), `${c.case}: _meta.firmware`);
      assert(typeof meta.codecVersion === 'string' && meta.codecVersion.length > 0, `${c.case}: _meta.codecVersion`);
      assertEqual(meta.schema, 1, `${c.case}: _meta.schema`);
      assertEqual(meta.resolver, 1, `${c.case}: _meta.resolver`);
      assert(!seen.has(c.case), `${c.case}: unique case name`);
      seen.add(c.case);
      // deterministic: a second dump is byte-identical (up to the codec version stamp)
      const again = await dumpCase(c);
      assertEqual(maskCodecVersion(fixtureText(again.meta, again.response)), maskCodecVersion(text), `${c.case}: the dump is deterministic`);
      // no private paths, no clock
      assert(!/[A-Za-z]:[\\/]|\/Users\/|\/home\/|AppData|repositorys/i.test(text), `${c.case}: no filesystem path in the fixture`);
      assert(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text), `${c.case}: no timestamp in the fixture`);
      assert(typeof doc.layout?.family === 'string' && doc.layout.family.length > 0, `${c.case}: the layout family`);
      if (c.device === 'am4') {
        assertEqual(doc.layout?.source, undefined, `${c.case}: AM4 has no source`);
        assertEqual(doc.layout?.selection, undefined, `${c.case}: AM4 has no selection`);
        assertEqual(doc.layout?.revision, undefined, `${c.case}: AM4 has no revision`);
        for (const page of doc.layout!.pages) {
          assertEqual(page.id, undefined, `${c.case}: AM4 page ${page.name} has no id`);
          assertEqual(page.geometry, undefined, `${c.case}: AM4 page ${page.name} has no geometry`);
        }
      } else {
        assertEqual(doc.layout?.source?.device, c.device, `${c.case}: source.device`);
        assert(HEX16.test(doc.layout!.source!.revision), `${c.case}: source.revision is 16 hex`);
        assert(HEX16.test(doc.layout!.selection?.id ?? ''), `${c.case}: selection.id is 16 hex`);
        assert(HEX16.test(doc.layout!.revision ?? ''), `${c.case}: revision is 16 hex`);
        assertEqual(meta.familyRevision, doc.layout!.source!.revision, `${c.case}: _meta.familyRevision is the family digest`);
        assert(doc.layout!.pages.length > 0, `${c.case}: pages are served`);
        for (const page of doc.layout!.pages) {
          assert(typeof page.id === 'string' && page.id!.length > 0, `${c.case}: page ${page.name} has an id`);
          assert(!!page.geometry, `${c.case}: page ${page.name} has geometry`);
          for (const ctl of controlsOf(page)) {
            if (ctl.synthetic !== true) assert(typeof ctl.ord === 'number', `${c.case}: ${page.name}/${ctl.label} has its document ordinal`);
            if (ctl.widget === 'spacer') continue;
            assert(typeof ctl.oid === 'string' && ctl.oid!.length > 0, `${c.case}: ${page.name}/${ctl.label} has an occurrence id`);
          }
        }
      }
      // every parameter the case SETS must really be reflected in the dumped body (a raw value the wire
      // row decodes differently than plain — the Zoom — must show its DECODED ordinal, not the raw one).
      if (c.device !== 'am4' && c.params) {
        const profile = profileForModel(c.model!);
        const family = SLUG_FAMILY[c.slug]!;
        for (const [name, raw] of Object.entries(c.params)) {
          const def = profile.params[family]?.find((p) => p.name === name);
          assert(!!def, `${c.case}: the catalog has ${family}.${name}`);
          const expected = DECODED_ORDINAL[name] ?? raw;
          const enumHit = doc.enums?.find((e) => e.id === def!.paramId);
          if (enumHit) assertEqual(enumHit.value, expected, `${c.case}: ${name} enum value`);
          const selector = doc.layout?.selection?.selectors?.[name];
          if (selector !== undefined) assertEqual(selector, expected, `${c.case}: ${name} selection selector`);
          const isType = name === `${family}_TYPE` && doc.type != null;
          if (isType) assertEqual(doc.type!.value, expected, `${c.case}: ${name} type value`);
          assert(!!enumHit || selector !== undefined || isType, `${c.case}: ${name} is reflected in the dumped body`);
        }
      }
    }
    console.log(`  drivers/source-layout-fixtures: ${FIXTURE_CASES.length} stamped, deterministic fixtures (gen-3 geometry, AM4 without)`);
  }
}
