// Axe-Fx II (gen-2) driver unit tests — mocked transport, NO hardware. Verifies the driver's
// capabilities and that its write methods emit byte-exact frames from the forgefx-midi builders.
// (The read path — grid()/blockParams() — is exercised by the descriptor reader's own goldens
// upstream; here we prove the ForgeFX wiring emits the right wire frames.)
import {
  buildSetBlockParameterValue,
  buildSetBlockParameterValueInteger,
  buildSetBlockBypass,
  buildStorePreset,
  buildSetBlockChannel,
  buildSetGridCell,
  buildSetSceneNumber,
  buildSwitchPreset,
  buildGetPresetNumber,
  buildStateBroadcastTripleMessages,
} from 'forgefx-midi/gen2/axe-fx-ii';
import { createGen2Driver } from '../../src/drivers/gen2.js';
import { createGen2XlDriver } from '../../src/drivers/gen2xl.js';
import type { DriverCtx, DeviceEvent } from '../../src/drivers/types.js';
import { cadenceFor } from '../../src/drivers/telemetryProfiles.js';
import { MockTransport, assert, assertEqual, hex } from '../helpers/mock.js';
import { buildTestApp } from '../helpers/api.js';
import { fractalChecksum } from 'forgefx-midi/shared';

export const GEN2_CASE_COUNT = 16;

function makeDriver(): { driver: ReturnType<typeof createGen2Driver>; mock: MockTransport; events: DeviceEvent[] } {
  const mock = new MockTransport('midi', 'Axe-Fx II XL+');
  const events: DeviceEvent[] = [];
  const ctx: DriverCtx = { transport: async () => mock, emit: (e) => events.push(e), getCadence: () => cadenceFor(null, 'balanced') };
  return { driver: createGen2Driver(ctx), mock, events };
}
const eqFrame = (a: number[], b: number[], msg: string) => assert(hex(a) === hex(b), `${msg}: got ${hex(a)} want ${hex(b)}`);

const AMP1 = 106; // Amp 1 effectId (groupCode AMP)

export async function runGen2Tests(): Promise<void> {
  // 1. capabilities: a 4×12 grid device, 8 scenes, X/Y channels, no gen-3 telemetry.
  {
    const { driver } = makeDriver();
    const c = driver.capabilities;
    assertEqual(c.slotModel, 'grid', 'gen2 slotModel');
    assertEqual(c.grid?.rows, 4, 'gen2 rows');
    assertEqual(c.grid?.cols, 12, 'gen2 cols');
    assertEqual(c.scenes, 8, 'gen2 scenes');
    assertEqual(c.channels, true, 'gen2 channels');
    assertEqual(c.gridEdit, true, 'gen2 gridEdit');
    assertEqual(c.telemetry.tuner, false, 'gen2 no tuner telemetry');
    assertEqual(c.fullCapture, false, 'gen2 no full capture (no gen-3 self-describe walk)');
    assertEqual(driver.modelId, 0x07, 'gen2 modelId');
    assertEqual(driver.key, 'axe2', 'gen2 key');
  }

  // 2. continuous setParam → fn 0x2e SET_PARAM_DIRECT with the display value derived from the norm.
  //    amp.input_drive: paramId 1, display range 0..10 (linear) → norm 0.5 = display 5.
  {
    const { driver, mock } = makeDriver();
    await driver.setParam(AMP1, 1, 0.5, true);
    eqFrame(mock.sent[0], buildSetBlockParameterValue({ effectId: AMP1, paramId: 1 }, 5), 'gen2 continuous setParam');
  }

  // 3. discrete setParam → fn 0x02 integer write (value is the raw ordinal, rounded).
  {
    const { driver, mock } = makeDriver();
    await driver.setParam(AMP1, 0, 3, false);
    eqFrame(mock.sent[0], buildSetBlockParameterValueInteger({ effectId: AMP1, paramId: 0 }, 3), 'gen2 discrete setParam');
  }

  // 4. setBypass → fn 0x02 paramId 255 bypass write.
  {
    const { driver, mock } = makeDriver();
    await driver.setBypass(AMP1, true);
    eqFrame(mock.sent[0], buildSetBlockBypass(AMP1, true), 'gen2 setBypass');
  }

  // 5. setChannel → fn 0x11 channel switch (Y).
  {
    const { driver, mock } = makeDriver();
    await driver.setChannel(AMP1, 'Y');
    eqFrame(mock.sent[0], buildSetBlockChannel(AMP1, 'Y'), 'gen2 setChannel Y');
  }

  // 6. placeCell → fn 0x5A grid cell. `row`/`col` are the SHARED 1-indexed grid coordinates
  //    (the /preset/grid/cell contract; Axis sends 1-indexed for every device), and the gen-2 wire grid
  //    is also 1-indexed → they pass straight through, like gen-3/AM4. (Was row+1/col+1.)
  {
    const { driver, mock, events } = makeDriver();
    await driver.placeCell(1, 2, AMP1); // 1-indexed row 1, col 2
    eqFrame(mock.sent[0], buildSetGridCell({ row: 1, col: 2, blockId: AMP1 }), 'gen2 placeCell');
    assert(events.some((e) => e.type === 'changed' && e.scope === 'grid'), 'placeCell emits changed{grid}');
  }

  // 7. setScene → fn 0x29 scene switch (0-based passthrough), emits scene event.
  {
    const { driver, mock, events } = makeDriver();
    await driver.setScene(3);
    eqFrame(mock.sent[0], buildSetSceneNumber(3), 'gen2 setScene');
    assert(events.some((e) => e.type === 'scene' && e.index === 3), 'setScene emits scene event');
  }

  // 8. selectPreset → PC+bank switch preset (wire index).
  {
    const { driver, mock } = makeDriver();
    await driver.selectPreset(42);
    eqFrame(mock.sent[0], buildSwitchPreset(42), 'gen2 selectPreset');
  }

  // 9. The bottom-right cell (row 4, col 12) is addressable. The old +1 sent row 5 and threw
  //    "buildSetGridCell: row out of range (1..4): 5".
  {
    const { driver, mock } = makeDriver();
    await driver.placeCell(4, 12, AMP1);
    eqFrame(mock.sent[0], buildSetGridCell({ row: 4, col: 12, blockId: AMP1 }), 'gen2 placeCell bottom-right cell');
  }

  // XL reads the model-specific grid and name; editing and saving remain unavailable.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 0x06, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6 + (4 * 3 + 1) * 4] = AMP1;
    grid[6 + (4 * 4 + 1) * 4] = 72;
    grid[6 + (4 * 4 + 1) * 4 + 1] = 1;
    grid[6 + (4 * 4 + 1) * 4 + 2] = 0b1010;
    const name = [0xf0, 0, 1, 0x74, 0x06, 0x0f, 0x58, 0x4c, 0, 0, 0xf7];
    mock.reply = (req) => req[5] === 0x20 ? [grid] : req[5] === 0x0f ? [name] : [];
    const result = await driver.grid();
    assertEqual(result.name, 'XL', 'XL name');
    assertEqual(result.cells.length, 2, 'XL grid includes shunts');
    assertEqual(result.cells[0].effectId, AMP1, 'XL effect');
    assertEqual(result.cells[0].row, 1, 'XL row');
    assertEqual(result.cells[0].col, 3, 'XL column');
    assertEqual(result.cells[1].effectId, 200, 'XL shunt ID');
    assertEqual(result.cells[1].isShunt, true, 'XL shunt identified');
    assertEqual(result.cells[1].fromRows.join(','), '1,3', 'XL grid routing mask');
    assert(mock.sent.every((frame) => frame[4] === 0x06 && (frame[5] === 0x20 || frame[5] === 0x0f)), 'XL only sends model-specific reads');
    assert(!driver.restorePreset && !driver.setScene, 'unverified XL edits absent');
    assertEqual(driver.capabilities.supportsSave, true, 'XL save enabled');
    const catalog = driver.blocksCatalog!();
    assert(catalog.some((b) => b.page === 116 && b.name === 'Chorus 1'), 'XL catalog exposes tested Chorus 1');
    assert(catalog.some((b) => b.page === 117 && b.name === 'Chorus 2'), 'XL catalog exposes distinct instances');
    assert(!catalog.some((b) => [139, 140, 141].includes(b.page)), 'XL catalog excludes non-grid controls');
  }

  // A reply from the XL+ must not be accepted as an XL grid.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    mock.reply = () => [[0xf0, 0, 1, 0x74, 0x07, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7]];
    let failed = false;
    try { await driver.grid(); } catch { failed = true; }
    assert(failed, 'XL rejects wrong-model grid');
  }

  // Current preset reads use the XL model, reject corrupt responses, and coalesce concurrent polls.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const response = (model: number, number: number) => {
      const body = [0xf0, 0, 1, 0x74, model, 0x14, number >> 7, number & 0x7f];
      return [...body, fractalChecksum(body), 0xf7];
    };
    const name = [0xf0, 0, 1, 0x74, 0x06, 0x0f, 0x58, 0x4c, 0, 0, 0xf7];
    mock.reply = (req) => req[5] === 0x14 ? [response(6, 130)] : req[5] === 0x0f ? [name] : [];
    const [first, second] = await Promise.all([driver.presetRef!(), driver.presetRef!()]);
    assertEqual(first.number, 130, 'XL current number uses bank and position');
    assertEqual(first.name, 'XL', 'XL current name');
    assertEqual(second, first, 'concurrent XL current reads share a result');
    eqFrame(mock.sent[0], buildGetPresetNumber({ modelId: 6 }), 'XL current-preset query');
    assertEqual(mock.sent.length, 2, 'concurrent current reads issue one query pair');
    for (const bad of [response(7, 2), response(6, 768), [...response(6, 2).slice(0, -2), 0, 0xf7]]) {
      mock.reply = () => [bad];
      let failed = false;
      try { await driver.presetRef!(); } catch { failed = true; }
      assert(failed, 'XL rejects invalid current-preset response');
    }
    mock.reply = (req) => req[5] === 0x14 ? [response(6, 2)] : [];
    let failed = false;
    try { await driver.presetRef!(); } catch { failed = true; }
    assert(failed, 'XL fails explicitly if current name is unavailable');
  }

  // XL grid writes are addressed to the XL and require both an ACK and a matching reread.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 6, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6] = AMP1;
    let reject = false;
    let skipEdit = false;
    let noAck = false;
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, 89];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] === 0x20) return [[...grid]];
      if (req[5] === 5 || req[5] === 6) {
        if (!reject && !skipEdit && req[5] === 5) {
          grid[6 + req[8]! * 4] = req[6]!;
          grid[7 + req[8]! * 4] = req[7]!;
        }
        if (!reject && !skipEdit && req[5] === 6) {
          const index = 6 + req[7]! * 4 + 2;
          const bit = 1 << (req[6]! % 4);
          grid[index] = req[8] ? grid[index]! | bit : grid[index]! & ~bit;
        }
        if (noAck) return [];
        const body = [0xf0, 0, 1, 0x74, 6, 0x64, req[5], reject ? 4 : 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      return [];
    };
    assert((await driver.placeCell!(1, 2, 108)).ok, 'XL places block');
    assert((await driver.cable!(1, 1, 1, true)).ok, 'XL connects blocks');
    noAck = true;
    assert((await driver.cable!(1, 1, 1, false)).ok, 'XL disconnects blocks');
    noAck = false;
    assert((await driver.placeCell!(1, 2, 0)).ok, 'XL removes block');
    let failed = false;
    try { await driver.placeCell!(1, 2, 139); } catch { failed = true; }
    assert(failed, 'XL refuses non-grid controls as cells');
    reject = true;
    failed = false;
    try { await driver.placeCell!(1, 2, 108); } catch { failed = true; }
    assert(failed, 'XL rejects error ACK');
    reject = false;
    skipEdit = true;
    failed = false;
    try { await driver.placeCell!(1, 2, 108); } catch { failed = true; }
    assert(failed, 'XL rejects ACK without observed edit');
    assert(mock.sent.filter((frame) => frame[5] === 5 || frame[5] === 6).every((frame) => frame[4] === 6), 'XL writes use its own model');
  }

  // XL save uses its own model and succeeds only on an explicit OK acknowledgement.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    let code: number | null = 0;
    mock.reply = () => {
      if (code === null) return [];
      const body = [0xf0, 0, 1, 0x74, 6, 0x64, 0x1d, code];
      return [[...body, fractalChecksum(body), 0xf7]];
    };
    assertEqual((await driver.store!(200)).ok, true, 'XL save acknowledged');
    eqFrame(mock.sent[0]!, buildStorePreset(200, { modelId: 6 }), 'XL save frame');
    for (const [reply, location] of [[5, 1], [null, 1], [0, 768]] as const) {
      code = reply;
      let failed = false;
      try { await driver.store!(location); } catch { failed = true; }
      assert(failed, 'XL reports an unconfirmed or invalid save');
    }
    assertEqual(mock.sent.length, 3, 'XL invalid location sends nothing');
  }

  // XL writes are raw wire values, confirmed by reading them back.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const events: DeviceEvent[] = [];
    const ctx: DriverCtx = { transport: async () => mock, emit: (e) => events.push(e), getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 6, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6] = AMP1;
    const values = new Map<number, number>();
    let ignoreWrites = false;
    let preset = 0;
    let movePreset = false;
    const send = mock.sendQueued.bind(mock);
    mock.sendQueued = async (frame) => {
      await send(frame);
      if (!ignoreWrites) values.set(frame[8]! | (frame[9]! << 7), frame[10]! | (frame[11]! << 7) | (frame[12]! << 14));
    };
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, movePreset ? preset++ : 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] === 0x20) return [grid];
      if (req[5] === 0x0e) return [[0xf0, 0, 1, 0x74, 6, 0x0e, values.get(255) ? 2 : 3, 1, 0, 0, 0, 0xf7]];
      if (req[5] !== 2) return [];
      const paramId = req[8]! | (req[9]! << 7);
      const value = values.get(paramId) ?? 0;
      const body = [0xf0, 0, 1, 0x74, 6, 2, ...req.slice(6, 10), value & 0x7f, (value >> 7) & 0x7f, value >> 14, 0, 0, 0, 0, 0, 0x31, 0];
      return [[...body, fractalChecksum(body), 0xf7]];
    };
    const writes = () => mock.sent.filter((frame) => frame[5] === 2 && frame[13] === 1);
    assertEqual((await driver.setParam!(AMP1, 1, 0.5, true)).ok, true, 'XL knob write confirmed');
    eqFrame(writes()[0]!, buildSetBlockParameterValueInteger({ effectId: AMP1, paramId: 1 }, 32768, { modelId: 6 }), 'XL knob wire value');
    assertEqual(events.length, 0, 'XL knob write does not reload');
    assertEqual((await driver.setParam!(AMP1, 0, 3, false)).ok, true, 'XL type write confirmed');
    assert(events.some((e) => e.type === 'changed'), 'XL type change reloads the block');
    assertEqual((await driver.setBypass!(AMP1, true)).ok, true, 'XL bypass confirmed');
    eqFrame(writes()[2]!, buildSetBlockBypass(AMP1, true, { modelId: 6 }), 'XL bypass frame');
    const placed = await driver.placedBlocks!();
    assertEqual(placed.length, 1, 'XL lists the placed block');
    assertEqual(placed[0]!.effectId, AMP1, 'XL placed block effect');
    assertEqual(placed[0]!.bypassed, true, 'XL placed block reports its bypass');
    ignoreWrites = true;
    assertEqual((await driver.setParam!(AMP1, 1, 0.9, true)).ok, false, 'XL ignored write is reported');

    const sent = writes().length;
    const rejected = [
      () => driver.setParam!(AMP1, 0, 32767, false),
      () => driver.setParam!(AMP1, 1, 1.5, true),
      () => driver.setParam!(AMP1, 1, 3, false),
      () => driver.setParam!(116, 1, 0.5, true),
      () => { movePreset = true; return driver.setParam!(AMP1, 1, 0.1, true); },
    ];
    for (const write of rejected) {
      let failed = false;
      try { await write(); } catch { failed = true; }
      assert(failed, 'XL refuses an unsafe write');
    }
    assertEqual(writes().length, sent, 'refused XL writes send no edit');
  }

  // XL block reads use the active channel and do not send any edit commands.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    let assigned = true;
    let wrongTarget = false;
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, 1];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] !== 7) return [];
      const field = req[10] | (req[11] << 7);
      const value = field === 0 ? (assigned ? 10 : 0) : field === 8 ? (wrongTarget ? 125 : 124) : field === 9 ? 5 : 0;
      const label = field === 0 ? (assigned ? 'EXTRN 1' : 'NONE') : '';
      const body = [0xf0, 0, 1, 0x74, 6, 7, ...req.slice(6, 12), value & 0x7f, value >> 7, 0,
        ...Array.from(label, (c) => c.charCodeAt(0)), 0];
      return [[...body, fractalChecksum(body), 0xf7]];
    };
    const modifier = await driver.readModifier!(124, 5);
    assertEqual(modifier.fields.length, 15, 'XL modifier fields');
    assertEqual(modifier.fields[0].label, 'EXTRN 1', 'XL modifier source');
    assert(mock.sent.every((f) => f[5] === 0x14 || (f[5] === 7 && f[15] === 0)), 'XL modifier reads never write');
    assigned = false;
    assertEqual((await driver.readModifier!(124, 5)).fields.length, 1, 'XL unassigned modifier reads source only');
    assigned = true;
    wrongTarget = true;
    let failed = false;
    try { await driver.readModifier!(124, 5); } catch { failed = true; }
    assert(failed, 'XL rejects mismatched modifier target');
  }

  // XL block reads use the active channel and do not send any edit commands.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 6, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6] = AMP1;
    let bulk = buildStateBroadcastTripleMessages(AMP1, [1, 32767, 2, 65534], { modelId: 6 });
    let tag = 3;
    let numberReads = 0;
    let changePreset = false;
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, changePreset && numberReads++ > 0 ? 1 : 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] === 0x20) return [grid];
      if (req[5] === 0x0e) return [[0xf0, 0, 1, 0x74, 6, 0x0e, tag, 1, 0, 0, 0, 0xf7]];
      if (req[5] === 0x1f) return [bulk.header, ...bulk.chunks, bulk.footer];
      return [];
    };
    const x = await driver.blockParams!(AMP1);
    assertEqual(x.activeChannel, 'X', 'XL active X channel');
    assertEqual(x.named.find((p) => p.id === 1)?.value, 5, 'XL X input drive');
    assertEqual(x.type?.name, '65 BASSGUY NRML', 'XL X amp type');
    tag = 1;
    const y = await driver.blockParams!(AMP1);
    assertEqual(y.activeChannel, 'Y', 'XL active Y channel');
    assertEqual(y.named.find((p) => p.id === 1)?.value, 10, 'XL Y input drive');
    assertEqual(y.type?.name, 'VIBRATO VERB', 'XL Y amp type');
    bulk = buildStateBroadcastTripleMessages(AMP1, [1, 32767, 32767, 65534], { modelId: 6 });
    const unknownType = await driver.blockParams!(AMP1);
    assertEqual(unknownType.type?.name, 'Type 32767 (raw)', 'XL unknown type remains numeric');
    assert(mock.sent.every((frame) => [0x14, 0x20, 0x0e, 0x1f].includes(frame[5])), 'XL block reads never write');
    changePreset = true;
    numberReads = 0;
    let failed = false;
    try { await driver.blockParams!(AMP1); } catch { failed = true; }
    assert(failed, 'XL rejects parameters when the preset changes during the read');
  }

  // Wah frequencies are read individually and only presented when valid.
  {
    const wah = 124;
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 6, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6] = wah;
    const bulk = buildStateBroadcastTripleMessages(wah, new Array<number>(40).fill(39455), { modelId: 6 });
    let badFrequency = false;
    let stateReads = 0;
    let changeChannel = false;
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] === 0x20) return [grid];
      if (req[5] === 0x0e) {
        const tag = changeChannel && stateReads++ > 0 ? 1 : 3;
        return [[0xf0, 0, 1, 0x74, 6, 0x0e, tag, 1, 0, 0, 0, 0xf7]];
      }
      if (req[5] === 0x1f) return [bulk.header, ...bulk.chunks, bulk.footer];
      if (req[5] === 2) {
        const label = req[8] === 1 ? '400 Hz' : req[8] === 3 ? '5.74' : req[8] === 4 ? '7.50' : badFrequency ? 'unknown' : '2 kHz';
        const body = [0xf0, 0, 1, 0x74, 6, 2, wah, 0, req[8]!, 0, 1, 2, 0, 0, 0, 0, 0, 0, ...Array.from(label, (c) => c.charCodeAt(0)), 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      return [];
    };
    const result = await driver.blockParams!(wah);
    assertEqual(result.named.find((p) => p.id === 1)?.value, 400, 'XL wah minimum from device label');
    assertEqual(result.named.find((p) => p.id === 2)?.value, 2000, 'XL wah maximum converts kHz');
    assertEqual(result.named.find((p) => p.id === 2)?.unit, 'Hz', 'XL wah frequency unit');
    assertEqual(result.named.find((p) => p.id === 3)?.value, 5.74, 'XL wah resonance from device label');
    assertEqual(result.named.find((p) => p.id === 4)?.value, 7.5, 'XL wah tracking from device label');
    assertEqual(result.visuals?.[0]?.roles.freqStart, 1, 'XL wah graph uses measured minimum');
    assertEqual(result.visuals?.[0]?.roles.control, undefined, 'XL wah graph does not claim live pedal position');
    assert(mock.sent.every((frame) => [0x14, 0x20, 0x0e, 0x1f].includes(frame[5]) || (frame[5] === 2 && frame[13] === 0)), 'XL wah reads never write');
    badFrequency = true;
    const unavailable = await driver.blockParams!(wah);
    assert(!unavailable.named.some((p) => p.id === 2), 'invalid XL wah frequency is not fabricated');
    assert(unavailable.unavailableParams?.some((p) => p.id === 2), 'invalid XL wah frequency is unavailable');
    assertEqual(unavailable.visuals?.length, 0, 'XL wah graph unavailable without both frequencies');
    badFrequency = false;
    changeChannel = true;
    stateReads = 0;
    let failed = false;
    try { await driver.blockParams!(wah); } catch { failed = true; }
    assert(failed, 'XL rejects wah read if channel changes');
  }

  // XL knobs carry device-true range so Axis shows dB instead of the raw 0..1 norm.
  {
    const cab = 109;
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 6, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6] = cab;
    const values = new Array<number>(80).fill(0);
    values[9] = 4936; // Level: -72.47 dB on the -80..+20 dB range
    const bulk = buildStateBroadcastTripleMessages(cab, values, { modelId: 6 });
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] === 0x20) return [grid];
      if (req[5] === 0x0e) return [[0xf0, 0, 1, 0x74, 6, 0x0e, 3, 1, 0, 0, 0, 0xf7]];
      if (req[5] === 0x1f) return [bulk.header, ...bulk.chunks, bulk.footer];
      return [];
    };
    const level = (await driver.blockParams!(cab)).named.find((p) => p.id === 9);
    assertEqual(level?.unit, 'dB', 'XL cab level unit');
    assertEqual(level?.min, -80, 'XL cab level minimum');
    assertEqual(level?.max, 20, 'XL cab level maximum');
    assert(Math.abs((level?.value ?? 0) - -72.47) < 0.01, 'XL cab level decodes to dB');
  }

  // The live block-state query supplies bypass even when its dump value uses an unsupported format.
  {
    const phaser = 122;
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 6, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6] = phaser;
    const bulk = buildStateBroadcastTripleMessages(phaser, new Array<number>(40).fill(0), { modelId: 6 });
    const chunk = bulk.chunks[0];
    chunk.splice(8 + 16 * 3, 3, 1, 0, 4);
    chunk[chunk.length - 2] = fractalChecksum(chunk.slice(0, -2));
    let tag = 2;
    mock.reply = (req) => {
      if (req[5] === 0x14) {
        const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      }
      if (req[5] === 0x20) return [grid];
      if (req[5] === 0x0e) return [[0xf0, 0, 1, 0x74, 6, 0x0e, tag, 1, 0, 0, 0, 0xf7]];
      if (req[5] === 0x1f) return [bulk.header, ...bulk.chunks, bulk.footer];
      return [];
    };
    const bypassed = await driver.blockParams!(phaser);
    assertEqual(bypassed.bypassed, true, 'XL block reports bypassed state');
    assertEqual(bypassed.type?.name, 'DIGITAL MONO', 'XL phaser type');
    assertEqual(bypassed.blockState?.bypassMode?.value, 0, 'XL bypass mode is exposed in the block state');
    assertEqual(bypassed.blockState?.bypassMode?.options[0]?.label, 'THRU', 'XL bypass mode uses the catalog labels');
    assertEqual(bypassed.enums.find((p) => p.name === 'Bypass')?.value, 1, 'XL bypassed from live state');
    assert(!bypassed.unavailableParams?.some((p) => p.name === 'Bypass'), 'XL bypass is available');
    tag = 3;
    const engaged = await driver.blockParams!(phaser);
    assertEqual(engaged.bypassed, false, 'XL block reports engaged state');
    assertEqual(engaged.enums.find((p) => p.name === 'Bypass')?.value, 0, 'XL engaged from live state');
  }

  {
    const { app, mock } = await buildTestApp(0x06);
    try {
      mock.reply = (req) => {
        if (req[5] === 0x14) {
          const body = [0xf0, 0, 1, 0x74, 6, 0x14, 0, 2];
          return [[...body, fractalChecksum(body), 0xf7]];
        }
        return req[5] === 0x0f ? [[0xf0, 0, 1, 0x74, 6, 0x0f, 0x58, 0x4c, 0, 0, 0xf7]] : [];
      };
      const current = await app.inject({ method: 'GET', url: '/preset' });
      assertEqual(current.statusCode, 200, 'XL current-preset route');
      assertEqual(current.json().number, 2, 'XL current-preset route number');
      assertEqual(current.json().name, 'XL', 'XL current-preset route name');
      mock.reply = () => [];
      const failed = await app.inject({ method: 'GET', url: '/preset' });
      assert(failed.statusCode >= 500, 'failed XL current-preset read is not returned as a valid slot');
    } finally {
      await app.close();
    }
  }

  // Unimplemented XL edit routes must refuse edits without sending MIDI frames.
  {
    const { app, mock } = await buildTestApp(0x06);
    try {
      const device = (await app.inject({ method: 'GET', url: '/device' })).json();
      assertEqual(device.capabilities.presets.count, 768, 'XL preset count capability');
      assertEqual(device.capabilities.presets.canScanNames, true, 'XL name scan capability');
      assertEqual(device.capabilities.presets.canSelect, true, 'XL preset selection enabled');
      assertEqual(device.capabilities.presets.liveQuery, true, 'XL current preset read enabled');
      assertEqual(device.capabilities.presets.canReadStoredName, true, 'XL individual name read enabled');
      const before = mock.sent.length;
      const requests = [
        { method: 'POST' as const, url: '/preset/blocks/106/channel', payload: { channel: 'Y' } },
      ];
      for (const request of requests) {
        const response = await app.inject(request);
        assertEqual(response.statusCode, 501, `XL refuses ${request.url}`);
      }
      assertEqual(mock.sent.length, before, 'XL edit routes send no MIDI');
    } finally {
      await app.close();
    }

    // Refreshing one cached slot reads only that slot, and failed reads must not look like empty names.
    {
      const { app, mock } = await buildTestApp(0x06);
      try {
        mock.reply = (req) => {
          const body = [0xf0, 0, 1, 0x74, 6, 0x15, req[6]!, req[7]!, 0x54, 0];
          return req[5] === 0x15 ? [[...body, fractalChecksum(body), 0xf7]] : [];
        };
        const before = mock.sent.length;
        const response = await app.inject({ method: 'GET', url: '/presets/130' });
        assertEqual(response.statusCode, 200, 'XL stored name route');
        assertEqual(response.json().name, 'T', 'XL stored name response');
        assertEqual(mock.sent.length, before + 1, 'one XL slot refresh sends one request');
        assertEqual(mock.sent[before]![6], 1, 'XL stored name bank');
        assertEqual(mock.sent[before]![7], 2, 'XL stored name position');
        mock.reply = () => [];
        const failed = await app.inject({ method: 'GET', url: '/presets/130' });
        assert(failed.statusCode >= 500, 'failed stored name read is not returned as empty');
      } finally {
        await app.close();
      }
    }

    // XL selection is bounded, targets model 0x06, and never claims a device acknowledgement.
    {
      const mock = new MockTransport('midi', 'Axe-Fx II XL');
      const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
      const driver = createGen2XlDriver(ctx);
      const result = await driver.selectPreset!(767);
      eqFrame(mock.sent[0], buildSwitchPreset(767, { modelId: 6 }), 'XL select last preset');
      assertEqual(result.confirmed, false, 'XL switch has no device acknowledgement');
      for (const n of [-1, 768, 1.5]) {
        let failed = false;
        try { await driver.selectPreset!(n); } catch { failed = true; }
        assert(failed, `XL refuses invalid slot ${n}`);
      }
      assertEqual(mock.sent.length, 1, 'invalid XL selection sends nothing');
    }

    {
      const { app, mock } = await buildTestApp(0x06);
      try {
        const before = mock.sent.length;
        const response = await app.inject({ method: 'POST', url: '/preset/select', payload: { number: 128 } });
        assertEqual(response.statusCode, 200, 'XL select route');
        assertEqual(response.json().confirmed, false, 'XL route reports unconfirmed switch');
        eqFrame(mock.sent[before], buildSwitchPreset(128, { modelId: 6 }), 'XL route selects bank B');
        const invalid = await app.inject({ method: 'POST', url: '/preset/select', payload: { number: 768 } });
        assert(invalid.statusCode >= 400, 'XL route rejects out-of-range slot');
        assertEqual(mock.sent.length, before + 1, 'XL route sends no invalid selection');
      } finally {
        await app.close();
      }
    }

    // The stored-name scan uses only non-recalling reads and covers all six XL banks.
    {
      const mock = new MockTransport('midi', 'Axe-Fx II XL');
      const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
      const driver = createGen2XlDriver(ctx);
      mock.reply = (req) => {
        const body = [0xf0, 0, 1, 0x74, 6, 0x15, req[6], req[7], 0x54, 0];
        return [[...body, fractalChecksum(body), 0xf7]];
      };
      const [result, same] = await Promise.all([driver.scanPresets!(), driver.scanPresets!()]);
      assertEqual(result, same, 'concurrent XL scans share a result');
      assertEqual(result.count, 768, 'XL scan count');
      assertEqual(result.presets[767].location, 767, 'XL last location');
      assertEqual(result.presets[767].name, 'T', 'XL last name');
      assertEqual(mock.sent.length, 768, 'only one XL scan');
      assert(mock.sent.every((frame) => frame[4] === 6 && frame[5] === 0x15), 'scan uses only XL name queries');
    }

    // A corrupt or missing reply fails the scan instead of marking remaining slots empty.
    {
      const mock = new MockTransport('midi', 'Axe-Fx II XL');
      const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
      const driver = createGen2XlDriver(ctx);
      mock.reply = () => [[0xf0, 0, 1, 0x74, 6, 0x15, 0, 0, 0x54, 0, 0, 0xf7]];
      let failed = false;
      try { await driver.scanPresets!(); } catch { failed = true; }
      assert(failed, 'XL scan rejects corrupt reply');
      assertEqual(mock.sent.length, 1, 'XL scan stops on failed read');
    }
  }
}
