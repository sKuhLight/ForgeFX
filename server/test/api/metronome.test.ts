// GET/PUT /metronome — composed from block 1 (GLOBAL toggle + three output levels) and block 2
// (CONTROLLERS tempo + tempo-to-use). The fake FM3 records every write, so the test pins the EXACT pids and
// order the partial PUT touches; a throwing read must answer `{supported:true, values:null}`, never 500.
import { buildTestApp } from '../helpers/api.js';
import { assert, assertEqual } from '../helpers/mock.js';
import type { BlockParamsDTO, DeviceDriver } from '../../src/drivers/types.js';

export const METRONOME_CASE_COUNT = 11;

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

function fakeFm3(opts: { failRead?: boolean } = {}): {
  driver: DeviceDriver;
  writes: Array<{ eid: number; pid: number; value: number; continuous: boolean }>;
  blocks: number[];
} {
  const writes: Array<{ eid: number; pid: number; value: number; continuous: boolean }> = [];
  const blocks: number[] = [];
  const global = (): BlockParamsDTO => ({
    block: 'GLOBAL', slug: 'global', page: -1, type: null,
    named: [
      { id: 119, name: 'GLOBAL_METLEVEL1', value: 0, norm: 2 / 3, min: -40, max: 20 },
      { id: 120, name: 'GLOBAL_METLEVEL2', value: -6, norm: 34 / 60, min: -40, max: 20 },
      { id: 121, name: 'GLOBAL_METLEVEL3', value: 20, norm: 1, min: -40, max: 20 }
    ],
    enums: [{ id: 14878, name: 'GLOBAL_METRONOME', value: 1, options: [{ value: 0, label: 'Off' }, { value: 1, label: 'On' }] }]
  });
  const controllers = (): BlockParamsDTO => ({
    block: 'CONTROLLERS', slug: 'controllers', page: -1, type: null,
    named: [{ id: 32, name: 'CONTROLLERS_TEMPO', value: 120, norm: 96 / 226, min: 24, max: 250 }],
    enums: [{ id: 33, name: 'CONTROLLERS_TEMPOTOUSE', value: 1, options: [{ value: 0, label: 'Preset' }, { value: 1, label: 'Global' }] }]
  });
  const driver = {
    modelId: 0x11,
    blockParams: async (eid: number) => {
      blocks.push(eid);
      if (opts.failRead) throw new Error('GLOBAL read failed');
      return eid === 1 ? global() : controllers();
    },
    setParam: async (eid: number, pid: number, value: number, continuous: boolean) => {
      writes.push({ eid, pid, value, continuous });
      return { ok: true };
    }
  } as unknown as DeviceDriver;
  return { driver, writes, blocks };
}

async function getState(): Promise<void> {
  const { driver } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const res = await app.inject({ method: 'GET', url: '/metronome' });
    assertEqual(res.statusCode, 200, 'GET /metronome status');
    const body = res.json() as { supported: boolean; values: { enabled: boolean; levels: { paramId: number; label: string; value: number }[]; tempo: number; tempoToUse: number } };
    assertEqual(body.supported, true, 'supported');
    assertEqual(body.values.enabled, true, 'enabled from the GLOBAL enum');
    assertEqual(body.values.levels.map((l) => l.paramId).join(','), '119,120,121', 'FM3 level pids');
    assertEqual(body.values.levels.map((l) => l.label).join(','), 'Output 1,Output 2,USB / Digital', 'served level labels');
    assertEqual(body.values.levels.map((l) => l.value).join(','), '0,-6,20', 'level values (dB)');
    assertEqual(body.values.levels.map((l) => `${l.min}..${l.max}`).join(','), '-40..20,-40..20,-40..20', 'served level ranges');
    assertEqual(body.values.tempo, 120, 'tempo');
    assertEqual(`${body.values.tempoMin}..${body.values.tempoMax}`, '24..250', 'served tempo range');
    assertEqual(body.values.tempoToUse, 1, 'tempoToUse');
  } finally { await app.close(); }
}

async function unresolvedReadIsNull(): Promise<void> {
  const { driver } = fakeFm3({ failRead: true });
  const { app } = await buildTestApp(0x11, driver);
  try {
    const res = await app.inject({ method: 'GET', url: '/metronome' });
    assertEqual(res.statusCode, 200, 'an unresolved GLOBAL read is not a 500');
    assertEqual(JSON.stringify(res.json()), JSON.stringify({ supported: true, values: null }), 'unresolved read → values null');
  } finally { await app.close(); }
}

async function putTouchesExactPids(): Promise<void> {
  const { driver, writes } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const res = await app.inject({
      method: 'PUT', url: '/metronome',
      body: { enabled: true, levels: [{ paramId: 119, value: 0 }, { paramId: 120, value: -6 }, { paramId: 121, value: 20 }], tempo: 120, tempoToUse: 1 }
    });
    assertEqual(res.statusCode, 200, 'PUT /metronome status');
    const got = writes.map((w) => `${w.eid}/${w.pid}/${w.continuous ? 'norm' : 'discrete'}`).join(',');
    assertEqual(got, '1/14878/discrete,1/119/norm,1/120/norm,1/121/norm,2/32/norm,2/33/discrete', 'exactly the metronome pids, in order');
    assert(near(writes[1]!.value, 40 / 60), 'level 0 dB normalizes to 40/60');
    assert(near(writes[2]!.value, 34 / 60), 'level -6 dB normalizes to 34/60');
    assert(near(writes[3]!.value, 1), 'level 20 dB normalizes to 1');
    assert(near(writes[4]!.value, 96 / 226), 'tempo 120 BPM normalizes over 24..250');
    const body = res.json() as { values: unknown };
    assert(body.values !== null, 'PUT returns the fresh state');
  } finally { await app.close(); }
}

async function putBatchValidatesBeforeWriting(): Promise<void> {
  const { driver, writes } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const badPid = await app.inject({ method: 'PUT', url: '/metronome', body: { enabled: true, levels: [{ paramId: 999, value: 0 }] } });
    assertEqual(badPid.statusCode, 400, 'an unknown pid in a batch is refused');
    assertEqual(writes.length, 0, 'nothing is written before the whole batch validates (toggle included)');
    const outOfRange = await app.inject({ method: 'PUT', url: '/metronome', body: { enabled: true, levels: [{ paramId: 119, value: 30 }] } });
    assertEqual(outOfRange.statusCode, 400, 'an out-of-range level is refused');
    assertEqual(writes.length, 0, 'nothing is written for the out-of-range batch either');
  } finally { await app.close(); }
}

async function putValidTwoFieldBatch(): Promise<void> {
  const { driver, writes } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const res = await app.inject({ method: 'PUT', url: '/metronome', body: { enabled: false, tempo: 121 } });
    assertEqual(res.statusCode, 200, 'a valid two-field batch succeeds');
    assertEqual(writes.map((w) => `${w.eid}/${w.pid}`).join(','), '1/14878,2/32', 'exactly the two named rows');
    assertEqual(writes[0]!.value, 0, 'toggle off');
    assert(near(writes[1]!.value, (121 - 24) / 226), 'tempo 121 normalizes over the served range');
  } finally { await app.close(); }
}

async function putBodyGuards(): Promise<void> {
  const { driver, writes } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const cases: Array<[string, unknown]> = [
      ['levels not an array', { levels: 'x' }],
      ['enabled not a boolean', { enabled: 'no' }],
      ['tempo not a number', { tempo: 'fast' }],
      ['tempoToUse outside 0/1', { tempoToUse: 2 }]
    ];
    for (const [label, body] of cases) {
      const res = await app.inject({ method: 'PUT', url: '/metronome', body });
      assertEqual(res.statusCode, 400, `400 for ${label}`);
    }
    assertEqual(writes.length, 0, 'a malformed body writes nothing');
  } finally { await app.close(); }
}

async function putPartialTouchesOnlyNamedRows(): Promise<void> {
  const { driver, writes } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const res = await app.inject({ method: 'PUT', url: '/metronome', body: { enabled: false } });
    assertEqual(res.statusCode, 200, 'partial PUT status');
    assertEqual(writes.length, 1, 'only the toggle is written');
    assertEqual(`${writes[0]!.eid}/${writes[0]!.pid}/${writes[0]!.value}`, '1/14878/0', 'toggle write');
  } finally { await app.close(); }
}

async function putRejectsUnknownLevel(): Promise<void> {
  const { driver, writes } = fakeFm3();
  const { app } = await buildTestApp(0x11, driver);
  try {
    const res = await app.inject({ method: 'PUT', url: '/metronome', body: { levels: [{ paramId: 14878, value: 0 }] } });
    assertEqual(res.statusCode, 400, 'a level pid outside 119..121 is refused');
    assertEqual(writes.length, 0, 'nothing is written for a refused patch');
  } finally { await app.close(); }
}

async function unsupportedDevices(): Promise<void> {
  for (const [modelId, name] of [[0x15, 'AM4'], [0x14, 'VP4']] as const) {
    const { app } = await buildTestApp(modelId);
    try {
      const get = await app.inject({ method: 'GET', url: '/metronome' });
      assertEqual(get.statusCode, 501, `${name} GET /metronome 501`);
      const put = await app.inject({ method: 'PUT', url: '/metronome', body: { enabled: true } });
      assertEqual(put.statusCode, 501, `${name} PUT /metronome 501`);
    } finally { await app.close(); }
  }
}

async function metronomePidMap(): Promise<void> {
  const { metronomePidsForModel } = await import('../../src/services/metronome.js');
  const fm3 = metronomePidsForModel(0x11);
  const fm9 = metronomePidsForModel(0x12);
  const axe3 = metronomePidsForModel(0x10);
  assertEqual(fm3?.toggle, 14878, 'FM3 toggle pid');
  assertEqual(fm9?.toggle, 14907, 'FM9 toggle pid');
  assertEqual(axe3?.toggle, 14655, 'III toggle pid');
  assertEqual(fm9?.levels.map((l) => l.paramId).join(','), '133,134,135', 'FM9 level pids');
  assertEqual(axe3?.levels.map((l) => l.paramId).join(','), '119,120,121', 'III level pids');
  assertEqual(fm3?.tempo, 32, 'tempo pid');
  assertEqual(fm3?.tempoToUse, 33, 'tempoToUse pid');
  assertEqual(metronomePidsForModel(0x15), null, 'AM4 has no metronome map');
  assertEqual(metronomePidsForModel(0x14), null, 'VP4 has no metronome map');
}

export async function runMetronomeTests(): Promise<void> {
  await getState();
  await unresolvedReadIsNull();
  await putTouchesExactPids();
  await putBatchValidatesBeforeWriting();
  await putValidTwoFieldBatch();
  await putBodyGuards();
  await putPartialTouchesOnlyNamedRows();
  await putRejectsUnknownLevel();
  await unsupportedDevices();
  await metronomePidMap();
}
