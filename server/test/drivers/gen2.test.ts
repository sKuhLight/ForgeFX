// Axe-Fx II (gen-2) driver unit tests — mocked transport, NO hardware. Verifies the driver's
// capabilities and that its write methods emit byte-exact frames from the forgefx-midi builders.
// (The read path — grid()/blockParams() — is exercised by the descriptor reader's own goldens
// upstream; here we prove the ForgeFX wiring emits the right wire frames.)
import {
  buildSetBlockParameterValue,
  buildSetBlockParameterValueInteger,
  buildSetBlockBypass,
  buildSetBlockChannel,
  buildSetGridCell,
  buildSetSceneNumber,
  buildSwitchPreset,
} from 'forgefx-midi/gen2/axe-fx-ii';
import { createGen2Driver } from '../../src/drivers/gen2.js';
import { createGen2XlDriver } from '../../src/drivers/gen2xl.js';
import type { DriverCtx, DeviceEvent } from '../../src/drivers/types.js';
import { cadenceFor } from '../../src/drivers/telemetryProfiles.js';
import { MockTransport, assert, assertEqual, hex } from '../helpers/mock.js';
import { buildTestApp } from '../helpers/api.js';

export const GEN2_CASE_COUNT = 12;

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

  // XL reads only the model-specific grid and name; no write methods are exposed.
  {
    const mock = new MockTransport('midi', 'Axe-Fx II XL');
    const ctx: DriverCtx = { transport: async () => mock, emit: () => {}, getCadence: () => cadenceFor(null, 'balanced') };
    const driver = createGen2XlDriver(ctx);
    const grid = [0xf0, 0, 1, 0x74, 0x06, 0x20, ...new Array<number>(48 * 4).fill(0), 0, 0xf7];
    grid[6 + (4 * 3 + 1) * 4] = AMP1;
    const name = [0xf0, 0, 1, 0x74, 0x06, 0x0f, 0x58, 0x4c, 0, 0, 0xf7];
    mock.reply = (req) => req[5] === 0x20 ? [grid] : req[5] === 0x0f ? [name] : [];
    const result = await driver.grid();
    assertEqual(result.name, 'XL', 'XL name');
    assertEqual(result.cells.length, 1, 'XL grid cell count');
    assertEqual(result.cells[0].effectId, AMP1, 'XL effect');
    assertEqual(result.cells[0].row, 1, 'XL row');
    assertEqual(result.cells[0].col, 3, 'XL column');
    assert(mock.sent.every((frame) => frame[4] === 0x06 && (frame[5] === 0x20 || frame[5] === 0x0f)), 'XL only sends model-specific reads');
    assert(!driver.setParam && !driver.store && !driver.restorePreset && !driver.selectPreset && !driver.placeCell && !driver.setScene, 'XL writes absent');
    assertEqual(driver.capabilities.supportsSave, false, 'XL save disabled');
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

  // The actual HTTP routes must refuse edits without sending any MIDI frames.
  {
    const { app, mock } = await buildTestApp(0x06);
    try {
      const before = mock.sent.length;
      const requests = [
        { method: 'PUT' as const, url: '/preset/blocks/106/params/1', payload: { value: 0.5, continuous: true } },
        { method: 'PUT' as const, url: '/preset/grid/cell', payload: { row: 1, col: 1, blockId: 106 } },
        { method: 'POST' as const, url: '/preset/select', payload: { number: 1 } },
        { method: 'POST' as const, url: '/preset/store', payload: { number: 1 } },
      ];
      for (const request of requests) {
        const response = await app.inject(request);
        assertEqual(response.statusCode, 501, `XL refuses ${request.url}`);
      }
      assertEqual(mock.sent.length, before, 'XL edit routes send no MIDI');
    } finally {
      await app.close();
    }
  }
}
