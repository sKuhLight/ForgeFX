// The unit's own cab/IR names (User + Scratchpad banks), read live on the FM3. Pinned here:
//   • a refresh asks for every slot of both banks by cab id (bank * 1024 + slot: 0x0800.. and 0x1000..), in
//     order, and lists the answers beside the bundled firmware banks;
//   • a read with a lost reply is dropped whole (replies name no slot, so later ones cannot be trusted);
//   • the cab block names the loaded user IR with ONE query, and falls back to its number on silence;
//   • a new session forgets the names; a model without a verified live bank sends no name read.
// Mocked transport, no hardware.
import { createGen3Driver } from '../../src/drivers/gen3.js';
import { cadenceFor } from '../../src/drivers/telemetryProfiles.js';
import { profileForModel } from '../../src/devices.js';
import { packValue16 } from 'forgefx-midi/gen3/axe-fx-iii';
import { MockTransport, assert, assertEqual } from '../helpers/mock.js';

export const CAB_NAMES_CASE_COUNT = 5;

const FM3 = 0x11;
const FM9 = 0x12;
const CAB_EID = 62;
const USER_BASE = 0x800;
const SCRATCH_BASE = 0x1000;

function sysex(model: number, fn: number, payload: readonly number[]): number[] {
  const body = [0xf0, 0x00, 0x01, 0x74, model, fn, ...payload];
  let cs = 0;
  for (const b of body) cs ^= b;
  return [...body, cs & 0x7f, 0xf7];
}

/** A 32-byte name reply as an FM3 sends it: 15-byte header (sub echo, a `c` word that only tells used from
 *  unused, payload count), then the MSB-first septet stream. Bytes after the NUL are left over from earlier names. */
function nameReply(model: number, name: string): number[] {
  const raw = Array.from({ length: 32 }, (_, i) => (i < name.length ? name.charCodeAt(i) : i === name.length || i > 25 ? 0 : 0x37));
  const septets: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of raw) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 7) { bits -= 7; septets.push((acc >> bits) & 0x7f); acc &= (1 << bits) - 1; }
  }
  if (bits > 0) septets.push((acc << (7 - bits)) & 0x7f);
  return sysex(model, 0x01, [0x4b, 0, 0, 0, 0, 0, ...(name === '<EMPTY>' ? [0x7f, 0x01] : [0x01, 0x00]), 0, 0, 0, 0, 0, 32, 0, ...septets]);
}

const isNameQuery = (f: readonly number[]) => f[5] === 0x01 && f[6] === 0x4b && f[7] === 0;
const cabIdOf = (f: readonly number[]) => f[12]! | (f[13]! << 7) | (f[14]! << 14);

/** A unit whose slots answer `names` (cab id → name, `<EMPTY>` elsewhere) and whose cab block reads `cab`. */
function unit(model: number, names: Record<number, string>, opts: { cab?: Record<number, number>; silentAt?: number } = {}) {
  const profile = profileForModel(model);
  const mock = new MockTransport('serial', 'mock-cab-names');
  mock.isOpen = true;
  const values = new Array<number>(profile.rangeSections.CABINET!.stride * 4).fill(0);
  for (const [pid, v] of Object.entries(opts.cab ?? {})) values[Number(pid)] = v;
  mock.reply = (req) => {
    if (isNameQuery(req)) return cabIdOf(req) === opts.silentAt ? [] : [nameReply(model, names[cabIdOf(req)] ?? '<EMPTY>')];
    if (req[5] !== 0x1f) return [];
    return [
      sysex(model, 0x74, [CAB_EID, 0, values.length & 0x7f, (values.length >> 7) & 0x7f, 0x07]),
      sysex(model, 0x75, [0x00, 0x02, ...values.flatMap((v) => packValue16(v))]),
      sysex(model, 0x76, []),
    ];
  };
  const driver = createGen3Driver(profile, { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') });
  return { driver, asked: () => mock.sent.filter(isNameQuery).map(cabIdOf) };
}

export async function runCabNamesTests(): Promise<void> {
  const names = { [USER_BASE]: 'MY CAB 57', [USER_BASE + 451]: 'MY CAB 421   ', [SCRATCH_BASE + 1]: 'SCRATCH TWO' };

  { // 1: the full read
    const { driver, asked } = unit(FM3, names);
    const before = await driver.cabIrs!(false);
    assert(!('USER' in before), 'no USER bank before a live read');
    assertEqual(asked().length, 0, 'a plain list sends nothing');
    const [banks, same] = await Promise.all([driver.cabIrs!(true), driver.cabIrs!(true)]);
    const want = [...Array.from({ length: 1024 }, (_, i) => USER_BASE + i), ...Array.from({ length: 16 }, (_, i) => SCRATCH_BASE + i)];
    assertEqual(asked().join(), want.join(), 'every User then Scratchpad slot asked once, in order, concurrent refreshes shared');
    assertEqual(JSON.stringify(same), JSON.stringify(banks), 'concurrent refreshes answer alike');
    assertEqual(banks.USER!.length, 1024, 'USER slots');
    assertEqual(banks.USER![0], 'MY CAB 57', 'USER 1');
    assertEqual(banks.USER![451], 'MY CAB 421', 'USER 452, padding trimmed');
    assertEqual(banks.USER![1], '<EMPTY>', 'unused slot kept, so indices stay slots');
    assertEqual(banks.SCRATCHPAD!.length, 16, 'SCRATCHPAD is the unit\'s own, not the bundled list');
    assertEqual(banks.SCRATCHPAD![1], 'SCRATCH TWO', 'SCRATCHPAD 2');
    assertEqual(JSON.stringify(banks['FACTORY 1']), JSON.stringify(before['FACTORY 1']), 'firmware banks untouched');
    assertEqual((await driver.cabIrs!(false)).USER![0], 'MY CAB 57', 'the last read keeps answering');
    driver.resetSession!();
    assert(!('USER' in (await driver.cabIrs!(false))), 'a new session forgets the names');
  }
  console.log('  drivers/cab-names: FM3 refresh reads User 0x800.. (1024) + Scratchpad 0x1000.. (16) in order; kept until a new session');

  { // 2: a lost reply
    const { driver, asked } = unit(FM3, names, { silentAt: USER_BASE + 5 });
    const banks = await driver.cabIrs!(true);
    assert(!('USER' in banks), 'an incomplete read lists nothing');
    assertEqual(asked().length, 6, 'the read stops at the lost reply');
  }
  console.log('  drivers/cab-names: a lost reply drops the whole read');

  const params = profileForModel(FM3).params.CABINET!;
  const pid = (name: string) => params.find((p) => p.name === name)!.paramId;
  const cab = { [pid('CABINET_BANK1')]: 2, [pid('CABINET_TYPE1')]: 451 };
  type State = { slots: { bank: { label: string }; irIndex: number; irName: string }[] };

  { // 3: the loaded IR's name
    const { driver, asked } = unit(FM3, names, { cab });
    const slot = ((await driver.cabState!(CAB_EID)) as State).slots[0]!;
    assertEqual(slot.bank.label, 'USER', 'slot 1 bank');
    assertEqual(slot.irIndex, 451, 'slot 1 index');
    assertEqual(slot.irName, 'MY CAB 421', 'slot 1 name');
    assertEqual(asked().join(), String(USER_BASE + 451), 'one name query, for the loaded slot');
  }
  { // 4: ... or its number
    const { driver } = unit(FM3, names, { cab, silentAt: USER_BASE + 451 });
    assertEqual(((await driver.cabState!(CAB_EID)) as State).slots[0]!.irName, '#451', 'no answer: the number');
  }
  console.log('  drivers/cab-names: the cab block names a loaded user IR with one query, or shows its number');

  { // 5: other models
    const { driver, asked } = unit(FM9, {});
    await driver.cabIrs!(true);
    assertEqual(asked().length, 0, 'FM9: not verified, so not asked');
  }
  console.log('  drivers/cab-names: no name read on a model without a verified live bank');
}
