// ForgeFX HTTP API — the Fastify app factory (Phase 6: unified device-agnostic API).
//
// Routes resolve the ACTIVE per-device driver from the registry (`await registry.driver()` — lazy
// one-time detection) and capability-gate optional driver methods: a device that can't do something
// answers `501 {error:'unsupported', capability}` instead of firing another model's frames at it.
// Connection/system concerns (ports, detect, SSE bus, telemetry supervisor) live on the registry.
//
// The gen-3 routes ARE the unified surface: every pre-Phase-6 gen-3 route keeps its path and a
// byte-identical response for FM3 (additive fields only). The old /am4/* routes are thin DEPRECATED
// ALIASES of the unified routes — same handler functions with param/body shims, `Deprecation` +
// `Sunset` headers, and a per-path hit counter surfaced in GET /diag.
//
// `buildApp(registry)` exists so the API tests can `app.inject()` against an ISOLATED mocked
// registry without listening; the production entry (index.ts) builds the app over the singleton
// registry and listens — identical behavior to the pre-factory module.
//
// The NON-TRIVIAL handler bodies (grid/blocks/param writes/preset ops/decode) live in
// runtime/handlers.ts and are shared verbatim with the browser-facing runtime router
// (runtime/router.ts) — this module keeps only the Fastify wiring, the deprecated /am4/* alias
// shims, SSE, static UI and the Node-gated cloud/remote/telemetry surface.
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { existsSync, statSync, createReadStream, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve, extname } from 'node:path';
import type { DeviceRegistry } from './drivers/registry.js';
import { parseHexBytes, sendErrorStatus } from './drivers/sendPolicy.js';
import * as backups from './services/backups.js';
import * as convert from './services/convert.js';
import type { ConverterPreset } from 'forgefx-midi/convert';
import { GRAPH_CURVE_SLOTS } from 'forgefx-midi/gen3/axe-fx-iii';
import * as deviceCache from './services/deviceCache.js';
import * as editorCacheImport from './services/editorCacheImport.js';
import * as editorCacheDiscovery from './services/editorCacheDiscovery.js';
import type { DiscoverOpts } from './services/editorCacheDiscovery.js';
import { FORBIDDEN_ORIGIN, REMOTE_RELAY_HEADER, createRequestPolicy, isStrictAllowed, loopbackOriginGuard, splitList, type RequestPolicyOptions } from './services/originGuard.js';
import { selectBindHost } from './services/bindHost.js';
import { staticTarget } from './services/staticFiles.js';
import * as cloudProfiles from './services/cloudProfiles.js';
import * as cloudShare from './services/cloudShare.js';
import * as diagnostics from './services/diagnosticCapture.js';
import * as contribution from './services/cacheContribution.js';
import * as definitionsFile from './services/definitionsFile.js';
import * as blockProbe from './services/blockProbe.js';
import * as store from './store.js';
import { createUnifiedHandlers, genericFlag, geometryFlag } from './runtime/handlers.js';
import { putStoreDoc } from './runtime/services.js';
import { FORBIDDEN_COLLECTION_BODY, isPrivateCollection, isWriteProtectedCollection } from './runtime/storeAccess.js';
import { registerLocalRoutes } from './localStore.js';
import { registerHelpRoutes } from './help.js';
import { telemetryStatus, uploadDebugReport, type DebugReport } from './telemetry.js';

/** This server's package version (server/package.json — one level above both src/ and dist/), stamped
 *  into diagnostic-capture bundles. 'unknown' where the file is not shipped next to the build. */
const FORGEFX_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

/** Optional seams for the API tests; production passes nothing (real disk, real discovery roots). */
export interface AppOptions {
  /** Editor-cache disk access: where discovery looks (platform/home/env/fs) and how a discovered
   *  candidate is read. Tests point discovery at a temp or fake tree and spy on the reader. */
  editorCaches?: { discover?: DiscoverOpts; readFile?: (path: string) => { name: string; bytes: Uint8Array } };
  /** Editor-cache contribution seams: a cloud client (tests pass a fake; production binds the AXIS_CLOUD one),
   *  and the dry-run switches that otherwise come from FORGEFX_CONTRIBUTE_DRY_RUN / FORGEFX_CONTRIBUTE_DRY_RUN_DIR. */
  contribute?: { cloud?: contribution.ContributionCloud | null; dryRun?: boolean; dryRunDir?: string | null };
  /** Shared device-definition seam: the cloud client `GET /device/cache/cloud`, the pull and the share routes use (tests
   *  pass a fake, also without AXIS_CLOUD; null = no cloud). Production passes nothing: the AXIS_CLOUD client, or the
   *  disabled answer. */
  cloudProfiles?: { cloud?: cloudShare.ShareCloud | null };
  /** Origin/Host policy inputs (services/originGuard.ts). Each field omitted = production: the
   *  FORGEFX_ALLOWED_ORIGINS / FORGEFX_ALLOWED_HOSTS env lists and `os.hostname()`. */
  http?: RequestPolicyOptions;
  /** Called for every route as it is registered (Fastify `onRoute`), before any route exists: lets the
   *  tests enumerate the whole surface. */
  onRoute?: (route: { method: string | string[]; url: string }) => void;
}

/** The 400 body for a JSON request body that does not parse (app-wide, see the parser in buildApp). */
export const INVALID_JSON_BODY = { error: 'invalid-json' } as const;
const INVALID_JSON_CODE = 'FORGEFX_INVALID_JSON';

/** Dry-run copy for a manual check: `<dir>/<sha256>.cache` (the redacted bytes, exactly what an upload would
 *  send) and `<dir>/<sha256>.json` (the exact reserve body). Node-only; a failure is logged, never fatal. */
function writeContributionDryRun(dir: string, a: NonNullable<contribution.ContributeResult['dryRunArtifacts']>, log: { info(msg: string): void; warn(msg: string): void }): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${a.sha256}.cache`), a.redacted);
    writeFileSync(join(dir, `${a.sha256}.json`), JSON.stringify(a.reserveBody, null, 2));
    log.info(`[forgefx] contribution dry run: wrote ${a.sha256}.cache (${a.redacted.length} B) + .json`);
  } catch (e) {
    log.warn(`[forgefx] contribution dry run: could not write the copy: ${(e as Error).message}`);
  }
}

export async function buildApp(registry: DeviceRegistry, opts: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
  if (opts.onRoute) { const onRoute = opts.onRoute; app.addHook('onRoute', (r) => onRoute({ method: r.method, url: r.url })); }

  // ── origin + host policy (FORGEFX-51, services/originGuard.ts) ──
  // ONE app-wide onRequest hook, added before anything else so it runs first on every route (CORS
  // preflights and the static/404 handler included): a Host that is not a loopback name, an
  // FORGEFX_ALLOWED_HOSTS entry or (non-loopback bind only) an IP literal / this machine's name → 403
  // forbidden-host (DNS rebinding); then, except on the public requests (GET /healthz, unmatched GETs =
  // static SPA), `Sec-Fetch-Site: cross-site` without a listed Origin, or an Origin that is not absent,
  // loopback, same-origin or an FORGEFX_ALLOWED_ORIGINS entry → 403 forbidden-origin. Routes that read
  // local files or reveal local paths add the STRICT loopbackOriginGuard (loopback peer) on top.
  const policy = createRequestPolicy({
    allowedOrigins: opts.http?.allowedOrigins ?? splitList(process.env.FORGEFX_ALLOWED_ORIGINS),
    allowedHosts: opts.http?.allowedHosts ?? splitList(process.env.FORGEFX_ALLOWED_HOSTS),
    machineHostnames: opts.http?.machineHostnames ?? [hostname()],
    // index.ts passes the address it listens on; the same default otherwise (loopback inside Electron)
    bindHost: opts.http?.bindHost ?? selectBindHost()
  });
  for (const e of policy.ignored) app.log.warn(`[forgefx] ignoring the unparseable allowlist entry ${e}`);
  app.addHook('onRequest', policy.onRequest);
  // CORS reflects loopback and operator-listed origins only (same-origin needs no CORS header; any other
  // origin was already refused above, or is on a public route whose answer it then cannot read).
  await app.register(cors, { origin: (origin, cb) => cb(null, policy.isCorsOrigin(origin)) });

  // tolerate an empty JSON body (no-body POSTs like /cloud/sync, /cloud/logout, /tempo/tap send
  // content-type: application/json with no payload → Fastify would 400 by default). A body that does not
  // parse is the client's error: 400 { error: 'invalid-json' } on every route (the error handler below).
  // Parsing is Fastify's own secure parser (secure-json-parse): a `__proto__` key or a
  // `constructor.prototype` path is refused like malformed JSON instead of reaching a handler.
  const secureJson = app.getDefaultJsonParser('error', 'error');
  const invalidJson = () => Object.assign(new Error(INVALID_JSON_BODY.error), { statusCode: 400, code: INVALID_JSON_CODE });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const s = body as string;
    if (!s || !s.length) return done(null, {});
    secureJson(req, s, (err, parsed) => (err ? done(invalidJson()) : done(null, parsed)));
  });
  // App-wide error handler: only the invalid-JSON shape is ours; every other error goes on to Fastify's
  // default handler unchanged. A route-level errorHandler that re-sends an error lands here too.
  app.setErrorHandler((err: { code?: string }, _req, reply) => {
    if (err.code === INVALID_JSON_CODE) return reply.code(400).send(INVALID_JSON_BODY);
    return reply.send(err);
  });
  // accept raw .syx bytes (preset files) on POST /preset/decode
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  // The unified handler bodies + capability gate — shared with the runtime router (see handlers.ts).
  const {
    driver, unsupported,
    gridH, presetGridH, presetSummaryH, presetParamsH, blocksH, sceneStateH, blockParamsH, layoutDiagH, setParamH, bypassH, sceneSetH,
    presetSelectH, presetStoreH, presetNameH, locationsH,
    backupH, restoreH, fwValidateH, deviceParamH, modModelH, modifierReadH,
    telemetryConfigH, telemetrySetH,
    metronomeH, metronomeSetH,
    decodeH, decodeBytes, definitionsDiffH
  } = createUnifiedHandlers(registry);

  // ── deprecated-alias plumbing (the folded /am4/* routes) ──
  // Every alias hit gets `Deprecation: true` + a `Sunset` date (≈ one release after Axis migrates to
  // the unified routes), bumps a per-path counter surfaced in GET /diag, and console-warns at most
  // once a minute per path so a chatty old client can't flood the log.
  const ALIAS_SUNSET = 'Tue, 01 Dec 2026 00:00:00 GMT';
  const aliasHits: Record<string, number> = {};
  const aliasLastWarn = new Map<string, number>();
  const deprecated = (req: FastifyRequest, reply: FastifyReply): void => {
    const p = req.routeOptions?.url ?? (req.url.split('?')[0] || req.url);
    aliasHits[p] = (aliasHits[p] ?? 0) + 1;
    void reply.header('Deprecation', 'true').header('Sunset', ALIAS_SUNSET);
    const now = Date.now();
    if ((aliasLastWarn.get(p) ?? 0) + 60_000 <= now) {
      aliasLastWarn.set(p, now);
      console.warn(`[forgefx] DEPRECATED alias ${req.method} ${p} — use the unified route instead (sunset ${ALIAS_SUNSET})`);
    }
  };

  // ── block & parameter help (curated tooltips; see help.ts) ──
  registerHelpRoutes(app, registry);

  // ── debug probe (raw read-only SysEx round-trip) ──
  // Malformed hex → 400 here. registry.rawRequest() then applies the probe policy (drivers/sendPolicy.ts)
  // before the transport is touched: not ONE SysEx frame ≤512 B → 400; anything but a read/query frame for
  // a known model, or (connected gen-3 unit) a frame byte-identical to a codec read/poll builder — tuner/
  // CPU/meter polls, tempo/scene GET, raw param-value GET 0x1B used by the FC read-back — or the exact
  // current-preset query for a connected Axe-Fx II XL → 403.
  app.post<{ Body: { hex?: unknown } | undefined }>('/debug/raw', async (req, reply) => {
    const bytes = parseHexBytes(req.body?.hex);
    if (!bytes) { reply.code(400); return { error: 'hex must be a non-empty, even-length string of hex digits' }; }
    try { return { frames: await registry.rawRequest(bytes) }; }
    catch (e) { reply.code(sendErrorStatus(e, 503)); return { error: (e as Error).message }; }
  });

  // ── system ──
  // /healthz carries the unified-API version handshake (mirrored as apiVersion on /device).
  app.get('/healthz', async () => {
    const h = await registry.health();
    return { ok: h.ok, api: { version: 2 }, device: h.device };
  });
  // full connection diagnostic for the desktop debug log, plus the deprecated-alias hit counters
  app.get('/diag', async () => ({ ...(await registry.diagnostics()), deprecatedAliasHits: { ...aliasHits } }));
  app.get('/device', () => registry.deviceInfo());
  app.get('/ports', () => registry.connections()); // serial + MIDI connections (Fractal flagged) + chosen + override
  app.post<{ Body: { transport?: 'serial' | 'midi'; id?: string | null; inId?: string | null; outId?: string | null; model?: string | null } }>('/ports/select', (req) => {
    const b = req.body ?? {};
    const model = b.model; // undefined = leave the profile override as-is; 'auto'/'' = clear it; else force it
    // MIDI (Axe-Fx III / FM9, or an FM3 via a MIDI→USB adapter): separate input + output endpoints
    if (b?.transport === 'midi' && b.inId && b.outId) return registry.selectConnection({ transport: 'midi', id: b.id || b.inId, inId: b.inId, outId: b.outId }, model);
    if (b?.id) return registry.selectConnection({ transport: b.transport === 'midi' ? 'midi' : 'serial', id: b.id }, model);
    return registry.selectConnection(null, model); // clear the port back to auto (a forced profile can remain via `model`)
  }); // manual pick

  // ── device cache (on-connect self-describe build; capability selfDescribe) ──
  // Status: current key + existence + live build progress + stored-doc meta.
  app.get('/device/cache', () => deviceCache.cacheStatus(store.defaultStore, registry));
  // Start a background build (501 no selfDescribe / no fullCapture; 501 reason:'firmware' for mode 'full' on a firmware
  // it has not been verified on — FAIL CLOSED: full mode on unknown/unreadable firmware is 501 too, no longer 503;
  // 503 no device/firmware for read-only; 409 already building). Read-only is never firmware-gated.
  // Profile v2: the walk MERGES into the stored doc (`replace: true` replaces it); `already` only when the doc holds
  // a complete local source of the requested kind; `scope` 'standard' | 'extended' (default 'extended' for a
  // read-only build when a walk-scope gate of the freshly read firmware is open): an extended build adds the
  // read-only extension walk (phase B) after the standard walk, which is persisted first; the terminal `done` event
  // carries `extension: 'done' | 'skipped' | 'aborted'` (+ `abortReason`), see services/deviceCache.ts.
  app.post<{ Body: { force?: boolean; mode?: 'read-only' | 'full'; scope?: 'standard' | 'extended'; replace?: boolean } }>('/device/cache/build', async (req, reply) => {
    const r = await deviceCache.startCacheBuild(store.defaultStore, registry, {
      force: req.body?.force, mode: req.body?.mode, scope: req.body?.scope, replace: req.body?.replace === true
    });
    reply.code(r.code);
    return r.body;
  });
  // Cancel the running build (idempotent).
  app.post('/device/cache/cancel', () => deviceCache.cancelCacheBuild(registry));
  // Delete the current key's stored cache.
  app.delete('/device/cache', () => deviceCache.deleteCache(store.defaultStore, registry));
  // Definitions diff: the bundled catalog against the applied profile (`family=` repeatable, `include=` parts). Reads
  // state the registry holds — no detection, no device traffic (runtime/handlers.ts definitionsDiffH).
  app.get<{ Querystring: { family?: string | string[]; include?: string | string[] } }>('/device/definitions/diff', (req, reply) =>
    definitionsDiffH(reply, { family: req.query.family, include: req.query.include }));
  // `.axisdefs` export / import (services/definitionsFile.ts; capability definitions.portable). The export is a plain GET
  // (the Remote relay may read it) whose file name rides in `Content-Disposition`. The import is STRICT-origin guarded like
  // the contribution routes (the person at this machine hands the file over, never a LAN page or a web page), takes the
  // file as the JSON body (≤ 8 MiB, a larger one answers 413 `too-large` before it is read) and is not on the Remote
  // allowlist. `?force=1` / `?replace=1` are the person's flags; a flag inside the file is not read.
  app.get('/device/definitions/export', async (_req, reply) => {
    const r = await definitionsFile.exportDefinitions(store.defaultStore, registry, { versions: { forgefx: FORGEFX_VERSION } });
    reply.code(r.code);
    if (r.filename) reply.header('content-disposition', definitionsFile.attachmentHeader(r.filename));
    return r.body;
  });
  app.post<{ Body: unknown; Querystring: { force?: string | string[]; replace?: string | string[] } }>(
    '/device/definitions/import',
    {
      onRequest: loopbackOriginGuard,
      bodyLimit: definitionsFile.AXISDEFS_MAX_BYTES,
      // a body over the limit never reaches the handler: answer it in the route's 413 shape
      errorHandler: (err: { statusCode?: number; code?: string }, req, reply) => {
        if (err.statusCode === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
          return reply.code(413).send(definitionsFile.tooLargeBody(Number(req.headers['content-length'] ?? NaN)));
        }
        return reply.send(err);
      }
    },
    async (req, reply) => {
      const r = await definitionsFile.importDefinitions(store.defaultStore, registry, req.body, {
        force: definitionsFile.flagOn(req.query.force), replace: definitionsFile.flagOn(req.query.replace)
      });
      reply.code(r.code);
      return r.body;
    }
  );

  // Block probe (services/blockProbe.ts): one read-only definition walk of a placed block the catalog does not know, so
  // the block map can bind it (gated per firmware: 501 reason 'firmware' until verified; 400/404/409/503/504 per the
  // service; every refusal before any device traffic). Not on the Remote allowlist (it walks the device and persists).
  app.post<{ Params: { eid: string } }>('/device/definitions/blocks/:eid/probe', async (req, reply) => {
    const r = await blockProbe.probeBlock(store.defaultStore, registry, req.params.eid);
    reply.code(r.code);
    return r.body;
  });

  // ── editor-cache import (SECOND cache source: an official-editor effectDefinitions_*.cache file;
  //    capability cacheImport). See services/editorCacheImport.ts + editorCacheDiscovery.ts. ──
  // Origin guards (FORGEFX-47, services/originGuard.ts): a foreign web page gets 403 before any fs
  // access (the app-wide hook). Sources and the `{ path }` import read the disk or return local paths:
  // STRICT on top (loopback or no Origin). The bytes import reads nothing local and keeps the app-wide
  // rule, so a LAN browser on a headless ForgeFX (Docker, Raspberry Pi) that serves the SPA can still
  // drop a .cache file.
  const discoverOpts = opts.editorCaches?.discover ?? {};
  const readCandidate = opts.editorCaches?.readFile ?? editorCacheDiscovery.readCandidateFile;
  // Sources: is a cache already persisted for the attached device + which on-disk editor caches exist.
  app.get('/device/cache/sources', { onRequest: loopbackOriginGuard }, async () => {
    const persisted = await editorCacheImport.isPersisted(store.defaultStore, registry);
    return { persisted, candidates: editorCacheDiscovery.discoverEditorCaches(discoverOpts) };
  });
  // Import: raw octet-stream of the .cache file + ?name=<filename> (& ?force=1), OR JSON { path } to
  // read a discovered candidate off disk. 501 no cacheImport, 409 model/firmware mismatch (force skips fw).
  // The app-wide hook applies; the `{ path }` branch re-checks the strict rule (403) before discovery
  // runs. `{ path }` must then be one of a fresh discovery's candidates (400 not-a-discovered-cache
  // otherwise; the path is never opened or stat-ed); the read uses the candidate's own path.
  // Profile v2: the editor cache MERGES into the stored doc; `?replace=1` (or `replace: true` next to `path`)
  // replaces the whole doc instead.
  app.post<{ Body: Buffer | { path?: string; replace?: boolean }; Querystring: { name?: string; force?: string; replace?: string } }>('/device/cache/import', async (req, reply) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    const b = req.body;
    const replace = req.query.replace === '1' || req.query.replace === 'true' || (!!b && !Buffer.isBuffer(b) && b.replace === true);
    let bytes: Uint8Array;
    let name: string;
    if (b && !Buffer.isBuffer(b) && typeof b.path === 'string' && b.path) {
      if (!isStrictAllowed(req.headers.origin, req.socket?.remoteAddress)) { reply.code(403); return { error: FORBIDDEN_ORIGIN }; }
      const candidate = editorCacheDiscovery.findDiscoveredCandidate(b.path, discoverOpts);
      if (!candidate) { reply.code(400); return { error: editorCacheImport.NOT_A_DISCOVERED_CACHE }; }
      try { const read = readCandidate(candidate.path); bytes = read.bytes; name = read.name; }
      catch (e) { reply.code(400); return { error: 'cannot read path', message: (e as Error).message }; }
    } else if (Buffer.isBuffer(b)) {
      const nm = req.query.name;
      if (!nm) { reply.code(400); return { error: 'missing ?name=<filename> for the uploaded .cache bytes' }; }
      bytes = new Uint8Array(b); name = nm;
    } else {
      reply.code(400); return { error: 'POST the .cache bytes as application/octet-stream with ?name=<filename>, or JSON { path }' };
    }
    const r = await editorCacheImport.importEditorCache(registry, store.defaultStore, bytes, { name, force, replace });
    reply.code(r.code);
    return r.body;
  });

  // ── editor-cache contribution (services/cacheContribution.ts; capability definitions.contribute) ──
  // Send the editor's definitions cache for the connected firmware to Axis Cloud: validated, user names
  // redacted, only the redacted copy uploaded. Every route is STRICT-origin guarded (the status lists local
  // paths; a POST reads a local file and consent must come from the person at this machine, not a web page).
  // Not on the Remote allowlist (remote.ts): the status GET is readable there, the POSTs are refused.
  // The cloud client is late-bound (set in the AXIS_CLOUD block below); without one the status says
  // cloud.enabled:false and an upload answers 503 cloud-disabled, while dry runs and decisions still work.
  // Dry run server-wide: FORGEFX_CONTRIBUTE_DRY_RUN=1, or FORGEFX_CONTRIBUTE_DRY_RUN_DIR=<dir>, which also writes
  // <dir>/<sha256>.cache (the redacted bytes) + <dir>/<sha256>.json (the exact reserve body) for a manual check.
  let contributionCloud: contribution.ContributionCloud | null = null;
  const contributionCloudOf = (): contribution.ContributionCloud | null =>
    opts.contribute?.cloud !== undefined ? opts.contribute.cloud : contributionCloud;
  const contributeDryRunDir = (): string | null =>
    opts.contribute?.dryRunDir !== undefined ? opts.contribute.dryRunDir : (process.env.FORGEFX_CONTRIBUTE_DRY_RUN_DIR || null);
  const contributeServerDryRun = (): boolean =>
    (opts.contribute?.dryRun ?? process.env.FORGEFX_CONTRIBUTE_DRY_RUN === '1') || !!contributeDryRunDir();
  app.get<{ Querystring: { refresh?: string } }>('/device/cache/contribute', { onRequest: loopbackOriginGuard }, async (req) =>
    contribution.contributionStatus(store.defaultStore, registry, contributionCloudOf(), editorCacheDiscovery.discoverEditorCaches(discoverOpts), {
      refresh: req.query.refresh === '1' || req.query.refresh === 'true'
    }));
  // Sources: JSON { source: { path }, consent, consentVersion, import?, acceptFirmwareMismatch?, dryRun?,
  // axisVersion? } with a path from a FRESH discovery (400 not-a-discovered-cache otherwise; never opened or
  // stat-ed), or the raw bytes as application/octet-stream + ?name=<file>&consent=1&consentVersion=2&... The
  // consent gate runs before any file is read. Body limit: the 4 MiB cap plus room for a JSON envelope.
  app.post<{ Body: Buffer | Record<string, unknown> | undefined; Querystring: Record<string, string | undefined> }>(
    '/device/cache/contribute',
    {
      onRequest: loopbackOriginGuard,
      bodyLimit: contribution.MAX_CONTRIBUTION_BYTES + 64 * 1024,
      // a body over the limit never reaches the handler: answer it in the contract's 413 shape
      errorHandler: (err: { statusCode?: number; code?: string }, req, reply) => {
        if (err.statusCode === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
          const r = contribution.bodyTooLarge(Number(req.headers['content-length'] ?? NaN));
          return reply.code(r.code).send(r.body);
        }
        return reply.send(err);
      }
    },
    async (req, reply) => {
      const b = req.body;
      const isBytes = Buffer.isBuffer(b);
      const f = contribution.parseContributionFlags((isBytes ? req.query : b && typeof b === 'object' ? b : {}) as Record<string, unknown>, isBytes);
      if (!f.ok) { reply.code(f.code); return f.body; }
      let source: { bytes: Uint8Array; name: string };
      if (isBytes) {
        const name = req.query.name;
        if (!name) { reply.code(400); return contribution.NO_SOURCE_BODY; }
        source = { bytes: new Uint8Array(b), name };
      } else {
        const path = (b as { source?: { path?: unknown } } | undefined)?.source?.path;
        if (typeof path !== 'string' || !path) { reply.code(400); return contribution.NO_SOURCE_BODY; }
        const candidate = editorCacheDiscovery.findDiscoveredCandidate(path, discoverOpts);
        if (!candidate) { reply.code(400); return contribution.NOT_A_DISCOVERED_CACHE_BODY; }
        // the size discovery saw: never read a file the cap refuses anyway
        const tooBig = contribution.sizeRefusal(candidate.size);
        if (tooBig) { reply.code(tooBig.code); return tooBig.body; }
        try { source = { bytes: readCandidate(candidate.path).bytes, name: candidate.file }; }
        catch (e) { reply.code(400); return { error: 'cannot-read-file', message: (e as Error).message }; }
      }
      const r = await contribution.contribute(store.defaultStore, registry, contributionCloudOf(), source, f.flags, {
        serverDryRun: contributeServerDryRun(), versions: { forgefx: FORGEFX_VERSION }
      });
      const dir = contributeDryRunDir();
      if (r.dryRunArtifacts && dir) writeContributionDryRun(dir, r.dryRunArtifacts, req.log);
      reply.code(r.code);
      return r.body;
    }
  );
  app.post<{ Body: unknown }>('/device/cache/contribute/decision', { onRequest: loopbackOriginGuard }, async (req, reply) => {
    const r = await contribution.setContributionDecision(store.defaultStore, registry, req.body);
    reply.code(r.code);
    return r.body;
  });
  app.post('/device/cache/contribute/withdraw', { onRequest: loopbackOriginGuard }, async (_req, reply) => {
    const r = await contribution.withdrawContribution(store.defaultStore, registry, contributionCloudOf(), { serverDryRun: contributeServerDryRun() });
    reply.code(r.code);
    return r.body;
  });

  // ── sharing device definitions (cloud v2; services/cloudShare.ts) ── a consented, deliberate step: the status says what
  // could be shared and what was; a share sends this install's own sanitized sources (consent gate first, `dryRun` answers
  // the exact envelopes and sends nothing); withdraw removes one share or all. Served with or without AXIS_CLOUD (the
  // cloud client is late-bound like the contribution's; without one the status says cloud.enabled:false and a send
  // answers 503 cloud-disabled). Behind the app-wide origin policy (ADR 0004); not on the Remote allowlist (remote.ts):
  // the status GET is readable there, the POSTs are refused.
  let shareCloud: cloudShare.ShareCloud | null = null;
  const shareCloudOf = (): cloudShare.ShareCloud | null =>
    opts.cloudProfiles?.cloud !== undefined ? opts.cloudProfiles.cloud : shareCloud;
  // over the Remote relay: `?refresh=1` is ignored (the remote does not make this install ask the cloud under its
  // sessions) and the anonymous shares are left out (which rows this install shared anonymously stays on this machine)
  app.get<{ Querystring: { refresh?: string } }>('/device/cache/cloud/share', async (req) => cloudShare.cloudShareStatus(
    shareCloudOf(), store.defaultStore, registry,
    { refresh: req.query.refresh === '1' || req.query.refresh === 'true', relayed: req.headers[REMOTE_RELAY_HEADER] !== undefined }
  ));
  app.post<{ Body: unknown }>('/device/cache/cloud/share', async (req, reply) => {
    const r = await cloudShare.cloudShare(shareCloudOf(), store.defaultStore, registry, req.body, { versions: { forgefx: FORGEFX_VERSION } });
    reply.code(r.code);
    return r.body;
  });
  app.post<{ Body: unknown }>('/device/cache/cloud/share/withdraw', async (req, reply) => {
    const r = await cloudShare.cloudShareWithdraw(shareCloudOf(), store.defaultStore, registry, req.body);
    reply.code(r.code);
    return r.body;
  });

  // ── unified handlers ──────────────────────────────────────────────────────────────────────────
  // Each capability-gated handler that a /am4/* alias folds into is a named function from
  // createUnifiedHandlers above: the unified route AND its alias call the SAME function (aliases
  // only shim params/body) — no fastify inject.

  // ── preset ──
  app.get('/preset', async (_req, reply) => {
    const d = await driver();
    if (!d.presetRef) return unsupported(reply, 'presetRef');
    return d.presetRef();
  });
  // Stored preset name (driver-backed since Phase 6; gen-3 keeps the {number, name:''} stub).
  app.get<{ Params: { n: string } }>('/presets/:n', (req) => presetNameH(Number(req.params.n)));
  // Decode any preset by number (non-disruptive) → library summary: name, scenes, unique blocks.
  app.get<{ Params: { n: string }; Querystring: { full?: string } }>('/presets/:n/summary', async (req, reply) =>
    presetSummaryH(reply, req.params.n, req.query.full === '1'));
  // Full per-block decoded params for one preset (every family/param) — deep-search + browser detail.
  app.get<{ Params: { n: string } }>('/presets/:n/params', async (req, reply) => presetParamsH(reply, req.params.n));
  // ── persistent store: documents (Axis config · library metadata · layouts) ──
  // Private collections (the auth sessions in `cloud`) are refused on every method: 403 forbidden-collection,
  // checked before the body is parsed and before anything is read or written (runtime/storeAccess.ts).
  const privateCollection = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const c = (req.params as { c?: unknown }).c;
    if (typeof c === 'string' && isPrivateCollection(c)) return reply.code(403).send(FORBIDDEN_COLLECTION_BODY);
    return undefined;
  };
  // writes: the private collections and the write-protected ones (state a dedicated API owns)
  const protectedWrite = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const c = (req.params as { c?: unknown }).c;
    if (typeof c === 'string' && isWriteProtectedCollection(c)) return reply.code(403).send(FORBIDDEN_COLLECTION_BODY);
    return undefined;
  };
  app.get<{ Params: { c: string } }>('/store/:c', { onRequest: privateCollection }, (req) => ({ docs: store.listDocs(req.params.c) }));
  app.get<{ Params: { c: string; id: string } }>('/store/:c/:id', { onRequest: privateCollection }, (req, reply) => {
    const d = store.getDoc(req.params.c, req.params.id);
    if (!d) { reply.code(404); return { error: 'not found' }; }
    return d;
  });
  // Config writes fan out to every live UI (host SSE + remote relay) — see runtime/services.ts.
  app.put<{ Params: { c: string; id: string }; Body: { data: unknown; origin?: string } }>('/store/:c/:id', { onRequest: protectedWrite }, (req) =>
    putStoreDoc(store.defaultStore, registry, req.params.c, req.params.id, req.body?.data, req.body?.origin));
  app.delete<{ Params: { c: string; id: string } }>('/store/:c/:id', { onRequest: protectedWrite }, (req) => { store.delDoc(req.params.c, req.params.id); return { ok: true }; });

  // ── local storage folder (Presets/ library + Sync/ plain-syx mirror; see localStore.ts) ──
  registerLocalRoutes(app, decodeBytes);

  // ── backups + version control ──
  // snapshot one preset (version control); body optional { source }
  app.post<{ Params: { n: string } }>('/backup/preset/:n', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.dumpRaw) return unsupported(reply, 'presetDump');
      const v = await backups.backupPreset(store.defaultStore, d, Number(req.params.n));
      return v ? { version: v } : (reply.code(422), { error: 'empty/invalid preset' });
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // full-device backup (long-running): body { label, from?, to? }
  app.post<{ Body: { label?: string; from?: number; to?: number } }>('/backup/device', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.dumpRaw) return unsupported(reply, 'presetDump');
      return await backups.backupDevice(store.defaultStore, d, req.body?.label ?? 'Device backup', req.body?.from ?? 0, req.body?.to ?? 511);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  app.get('/backups', () => ({ backups: store.listBackups() }));
  // load a stored version into the EDIT BUFFER (play it without occupying a slot)
  app.post<{ Params: { id: string } }>('/version/:id/load', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.loadPresetBytes) return unsupported(reply, 'loadPresetBytes');
      return await backups.loadVersion(store.defaultStore, d, req.params.id);
    } catch (e) { reply.code(sendErrorStatus(e, 503)); return { error: (e as Error).message }; }
  });
  // restore a snapshot to its origin slot (load + commit to that slot — destructive for the slot)
  app.post<{ Params: { id: string } }>('/version/:id/restore', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.loadPresetBytes || !d.store) return unsupported(reply, 'loadPresetBytes');
      return await backups.restoreVersion(store.defaultStore, d, req.params.id);
    } catch (e) { reply.code(sendErrorStatus(e, 503)); return { error: (e as Error).message }; }
  });
  // load a .syx preset dump (e.g. a cloud/file preset) into the edit buffer — the driver validates it
  // as ONE preset dump for the connected model (400 otherwise, see drivers/sendPolicy.ts)
  app.post('/preset/load', async (req, reply) => {
    const buf = req.body as Buffer | undefined;
    if (!buf || !buf.length) { reply.code(400); return { error: 'POST raw .syx bytes as application/octet-stream' }; }
    try {
      const d = await driver();
      if (!d.loadPresetBytes) return unsupported(reply, 'loadPresetBytes');
      return await d.loadPresetBytes(new Uint8Array(buf));
    } catch (e) { reply.code(sendErrorStatus(e, 503)); return { error: (e as Error).message }; }
  });
  // version history (all, or for one slot via ?location=)
  app.get<{ Querystring: { location?: string } }>('/versions', (req) => ({ versions: store.listPresetVersions(req.query.location != null ? Number(req.query.location) : undefined) }));
  // download a stored snapshot's raw .syx
  app.get<{ Params: { id: string } }>('/version/:id/syx', (req, reply) => {
    const bytes = store.getPresetVersionBytes(req.params.id);
    if (!bytes) { reply.code(404); return { error: 'not found' }; }
    reply.header('content-type', 'application/octet-stream');
    return Buffer.from(bytes);
  });

  // Decode an uploaded preset .syx → library summary. Offline (decode touches no transport).
  // Bodies: raw bytes as application/octet-stream (pre-Phase-6, byte-identical for gen-3 dumps)
  // OR JSON {bytes:number[]} (Phase 6). Model-byte-dispatched — an AM4 dump decodes via the AM4
  // offline decoder (see decodeH).
  app.post<{ Body: Buffer | { bytes?: number[] } }>('/preset/decode', async (req, reply) => {
    const b = req.body;
    if (Buffer.isBuffer(b)) {
      if (!b.length) { reply.code(400); return { error: 'POST raw .syx bytes as application/octet-stream' }; }
      return decodeH(reply, new Uint8Array(b));
    }
    const bytes = b && Array.isArray(b.bytes) ? b.bytes : null;
    if (!bytes || !bytes.length) { reply.code(400); return { error: 'POST raw .syx bytes as application/octet-stream, or JSON {bytes:number[]}' }; }
    return decodeH(reply, Uint8Array.from(bytes));
  });

  // Cross-device preset conversion. `source.syx` (base64) → OFFLINE decode of the uploaded dump
  // (gen-3 + AM4, model-byte dispatched; touches no device). `source` omitted → the CONNECTED device's
  // current preset, capability-gated (501 when the active driver's `presetConvert` is false). 400 for
  // an unknown target or an undecodable dump; the codec engine's per-decision events + severity summary
  // ride the 200 body. All codec calls live in services/convert.ts.
  app.post<{ Body: { targetDevice?: string; source?: { syx?: string } } }>('/preset/convert', async (req, reply) => {
    const targetDevice = req.body?.targetDevice;
    if (!convert.isConverterDeviceId(targetDevice)) {
      reply.code(400);
      return { error: 'unknown targetDevice', targetDevice: targetDevice ?? null, supported: convert.SUPPORTED_TARGETS };
    }
    const syxB64 = req.body?.source?.syx;
    try {
      if (typeof syxB64 === 'string' && syxB64.length > 0) {
        return convert.convertFromSyx(new Uint8Array(Buffer.from(syxB64, 'base64')), targetDevice);
      }
      const d = await driver();
      if (!d.capabilities.presetConvert) return unsupported(reply, 'presetConvert');
      return await convert.convertFromDriver(d, targetDevice);
    } catch (e) {
      const err = e as { statusCode?: number; message?: string };
      reply.code(err.statusCode ?? 503);
      return { error: err.message ?? 'conversion failed' };
    }
  });

  // Author a target-device preset `.syx` from a converted preset by FULL-BODY SYNTHESIS onto the codec's
  // bundled default FM3 scaffold. `source.syx` (base64) → OFFLINE source; omit `source` → the CONNECTED
  // device's current preset (capability-gated). `base.syx` (base64) is OPTIONAL — when supplied it must be a
  // valid FM3 dump and is used as the scaffold override (400 otherwise); when omitted the bundled scaffold is
  // used so NO base is needed. FM3 targets only (501 otherwise). NOTE: the returned bytes are FILE-level
  // valid only — a hardware load test on a real FM3 is still required.
  app.post<{ Body: { targetDevice?: string; preset?: ConverterPreset; source?: { syx?: string }; base?: { syx?: string }; name?: string; slot?: number } }>(
    '/preset/convert/export',
    async (req, reply) => {
      const targetDevice = req.body?.targetDevice;
      if (!convert.isConverterDeviceId(targetDevice)) {
        reply.code(400);
        return { error: 'unknown targetDevice', targetDevice: targetDevice ?? null, supported: convert.SUPPORTED_TARGETS };
      }
      const baseB64 = req.body?.base?.syx;
      const base =
        typeof baseB64 === 'string' && baseB64.length > 0
          ? new Uint8Array(Buffer.from(baseB64, 'base64'))
          : undefined;
      const editedPreset = req.body?.preset;
      const syxB64 = req.body?.source?.syx;
      try {
        // PREFERRED: an edited converter IR from the UI — author it DIRECTLY so the user's grid
        // routing/cables + block/param edits are carried verbatim (no re-convert from source).
        if (editedPreset && Array.isArray(editedPreset.blocks)) {
          return await convert.exportConvertedSyx({
            targetDevice,
            preset: editedPreset,
            base,
            name: req.body?.name,
            slot: req.body?.slot,
          });
        }
        if (typeof syxB64 === 'string' && syxB64.length > 0) {
          return await convert.exportConvertedSyx({
            targetDevice,
            sourceSyx: new Uint8Array(Buffer.from(syxB64, 'base64')),
            base,
            name: req.body?.name,
            slot: req.body?.slot,
          });
        }
        const d = await driver();
        if (!d.capabilities.presetConvert) return unsupported(reply, 'presetConvert');
        return await convert.exportConvertedSyx({ targetDevice, driver: d, base, name: req.body?.name, slot: req.body?.slot });
      } catch (e) {
        const err = e as { statusCode?: number; message?: string };
        reply.code(err.statusCode ?? 503);
        return { error: err.message ?? 'export failed' };
      }
    },
  );

  app.get('/preset/grid', async (_req, reply) => gridH(reply));
  // Grid of the STORED slot `:n` (never the edit buffer — that is /preset/grid); see presetGridH.
  app.get<{ Params: { n: string } }>('/presets/:n/grid', async (req, reply) => presetGridH(reply, req.params.n));
  app.get('/preset/blocks', async (_req, reply) => blocksH(reply));
  // Lightweight per-block bypass+channel (no preset dump) — Axis applies it to its cached grid on a scene change.
  app.get('/preset/scene-state', async (_req, reply) => sceneStateH(reply));
  app.post<{ Body: { number: number } }>('/preset/select', async (req, reply) => presetSelectH(reply, req.body.number));
  app.post<{ Body: { number?: number } }>('/preset/store', async (req, reply) => presetStoreH(reply, req.body?.number));
  // AM4 preset library scan → every stored location {location, code, name, isEmpty}. Capability
  // presets.canScanNames (gen-3 → 501 for now — a 512-slot name scan needs its own paced path).
  app.get('/preset/locations', async (_req, reply) => locationsH(reply));
  // Verbatim .syx dump of one preset (location omitted → active buffer). Capability backupDump.
  app.post<{ Body: { location?: number } }>('/preset/backup', async (req, reply) => backupH(reply, req.body?.location));
  // Verbatim re-emit of a preset dump to its stored location. Capability restoreDump.
  app.post<{ Body: { bytes?: number[] } }>('/preset/restore', async (req, reply) => restoreH(reply, req.body?.bytes));

  // ── catalog ──
  app.get('/blocks', async (_req, reply) => {
    const d = await driver();
    if (!d.blocksCatalog) return unsupported(reply, 'blocksCatalog');
    return d.blocksCatalog();
  });
  app.get<{ Params: { slug: string } }>('/blocks/:slug/types', async (req, reply) => {
    const d = await driver();
    if (!d.blockTypes) return unsupported(reply, 'blockTypes');
    return d.blockTypes(req.params.slug);
  });

  // ── live block params (addressed by the placed block's canonical address `addr`: gen-3 = the
  //    effect id, AM4 = the block's pidLow — exactly what each device's grid/blocks report) ──
  app.get<{ Params: { eid: string }; Querystring: { observe?: string; generic?: string | string[]; geometry?: string | string[] } }>(
    '/preset/blocks/:eid/params',
    async (req, reply) =>
      blockParamsH(reply, Number(req.params.eid), {
        observe: req.query.observe !== '0',
        generic: genericFlag(req.query.generic),
        // only on: the plain request hands the driver exactly the opts it always did (the parity suite pins them)
        ...(geometryFlag(req.query.geometry) ? { geometry: true } : {})
      })
  );
  app.get<{ Params: { eid: string; paramId: string } }>('/preset/blocks/:eid/params/:paramId/modifier',
    async (req, reply) => modifierReadH(reply, Number(req.params.eid), Number(req.params.paramId)));
  // WP10 development dump of a block's resolved source geometry (dev hooks only: 403 without FORGEFX_DEV_HOOKS=1,
  // never in production). Mirrored by the runtime router.
  app.get<{ Params: { eid: string } }>('/diag/layout/:eid', async (req, reply) => layoutDiagH(reply, Number(req.params.eid)));
  app.put<{ Params: { eid: string; paramId: string }; Body: { value: number; continuous?: boolean } }>(
    '/preset/blocks/:eid/params/:paramId',
    async (req, reply) => setParamH(reply, Number(req.params.eid), Number(req.params.paramId), req.body.value, req.body.continuous ?? true)
  );
  app.post<{ Params: { eid: string }; Body: { bypassed: boolean } }>('/preset/blocks/:eid/bypass', async (req, reply) => bypassH(reply, Number(req.params.eid), req.body.bypassed));
  app.post<{ Params: { eid: string }; Body: { channel: string } }>('/preset/blocks/:eid/channel', async (req, reply) => {
    const d = await driver();
    if (!d.setChannel) return unsupported(reply, 'channels');
    return d.setChannel(Number(req.params.eid), req.body.channel);
  });
  app.post<{ Params: { eid: string }; Body: { value: number } }>('/preset/blocks/:eid/type', async (req, reply) => {
    const d = await driver();
    if (!d.setType) return unsupported(reply, 'setType');
    return d.setType(Number(req.params.eid), req.body.value);
  });

  // ── grid editing (1-indexed row/col, matching FM-Edit) ──
  app.put<{ Body: { row: number; col: number; blockId: number } }>('/preset/grid/cell', async (req, reply) => {
    const d = await driver();
    if (!d.placeCell) return unsupported(reply, 'gridEdit');
    return d.placeCell(req.body.row, req.body.col, req.body.blockId);
  });
  app.post<{ Body: { srcRow: number; srcCol: number; destRow: number; connect?: boolean } }>('/preset/grid/cable', async (req, reply) => {
    const d = await driver();
    if (!d.cable) return unsupported(reply, 'gridEdit');
    return d.cable(req.body.srcRow, req.body.srcCol, req.body.destRow, req.body.connect ?? true);
  });
  app.post<{ Body: { row: number; col: number } }>('/preset/grid/select', async (req, reply) => {
    const d = await driver();
    if (!d.selectCell) return unsupported(reply, 'gridEdit');
    return d.selectCell(req.body.row, req.body.col);
  });

  // ── telemetry cadence-mode control (GET/PUT /telemetry/config) ──
  app.get('/telemetry/config', () => telemetryConfigH());
  app.put<{ Body: { mode?: string; meters?: boolean } }>('/telemetry/config', (req, reply) => telemetrySetH(reply, req.body?.mode, req.body?.meters));

  // ── telemetry: tuner · tempo · scene ──
  app.post<{ Body: { on: boolean } }>('/tuner', (req) => registry.setTuner(!!req.body?.on));
  app.get('/tempo', async (_req, reply) => {
    const d = await driver();
    if (!d.getTempo) return unsupported(reply, 'getTempo');
    return d.getTempo();
  });
  app.post<{ Body: { bpm: number } }>('/tempo', async (req, reply) => {
    const d = await driver();
    if (!d.setTempo) return unsupported(reply, 'setTempo');
    return d.setTempo(req.body.bpm);
  });
  app.post('/tempo/tap', async (_req, reply) => {
    const d = await driver();
    if (!d.tapTempo) return unsupported(reply, 'tapTempo');
    return d.tapTempo();
  });
  // GLOBAL metronome (capability `metronome`): toggle + three output levels (block 1) with tempo and
  // tempo-to-use (block 2). GET answers `{supported:true, values:null}` on an unresolved read; PUT is a
  // partial patch written sequentially through setParam (GLOBAL's persistent-write guard applies).
  app.get('/metronome', async (_req, reply) => metronomeH(reply));
  app.put<{ Body: { enabled?: boolean; levels?: { paramId: number; value: number }[]; tempo?: number; tempoToUse?: number } }>(
    '/metronome',
    async (req, reply) => metronomeSetH(reply, req.body)
  );
  app.get('/scene', async (_req, reply) => {
    const d = await driver();
    if (!d.getScene) return unsupported(reply, 'scenes');
    return d.getScene();
  });
  app.post<{ Body: { index: number } }>('/scene', async (req, reply) => sceneSetH(reply, req.body.index));
  // Rename a scene (0-based index) in the working buffer. Visible immediately; persist is a separate store.
  app.post<{ Body: { index: number; name: string } }>('/scene/name', async (req, reply) => {
    const d = await driver();
    if (!d.setSceneName) return unsupported(reply, 'scenes');
    return d.setSceneName(req.body.index, req.body.name);
  });
  // Rename the working-buffer preset. Visible immediately; persist is a separate store.
  app.post<{ Body: { name: string } }>('/preset/name', async (req, reply) => {
    const d = await driver();
    if (!d.setPresetName) return unsupported(reply, 'setPresetName');
    return d.setPresetName(req.body.name);
  });

  // auto-detect the connected Fractal unit (FM3/FM9/Axe-Fx/…) via the fn 0x00 handshake
  app.get('/device/detect', () => registry.detect());

  // cab IR names per bank (Factory 1/2, Legacy, Scratchpad) — refresh lets a driver merge live per-device banks.
  app.get<{ Querystring: { refresh?: string } }>('/cab/irs', async (req) => {
    if (req.query.refresh === '1') {
      const d = await driver();
      if (d.cabIrs) return d.cabIrs(true);
    }
    return registry.profile.cabIrs();
  });

  // Foot Controller + Modifier address models (field bases + config formula + enums). FM3-decoded;
  // null where the device's model isn't decoded yet. The client computes (eid,pid) from these and
  // reads/writes via the normal raw-read + setParam path.
  app.get('/fc/model', () => registry.profile.fcModel ?? null);
  // Modifier address model — unified superset DTO (always carries `bindingSupported`: gen-3 true,
  // AM4 false). Driver-backed since Phase 6; offline it serves the provisional profile's model.
  app.get('/mod/model', async () => modModelH());
  // Per-block monitor (meter) param table: paramName → {family, pid, role, min/maxDb}. Read-only pids
  // that ride the normal per-block read; Axis renders a meter per placed block from these. {} if none.
  app.get('/preset/monitors', () => registry.profile.monitorParams ?? {});
  // Live per-block audio meters: reads each placed monitored block's level (normalized 0..1) + dB.
  app.get('/preset/monitors/live', async (req, reply) => {
    const q = (req.query as { eid?: string }).eid;
    const eid = q != null && q !== '' ? Number(q) : undefined;
    try {
      const d = await driver();
      if (!d.liveMonitors) return unsupported(reply, 'liveMonitors');
      return await d.liveMonitors(Number.isFinite(eid as number) ? eid : undefined);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // Looper page telemetry (waveform envelope + playhead position + level). Empty for non-looper blocks.
  app.get('/preset/looper', async (req, reply) => {
    const q = (req.query as { eid?: string }).eid;
    const eid = q != null && q !== '' ? Number(q) : NaN;
    try {
      const d = await driver();
      if (!d.looperTelemetry) return unsupported(reply, 'looperTelemetry');
      if (!Number.isFinite(eid)) { reply.code(400); return { error: 'eid required' }; }
      return await d.looperTelemetry(eid);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // Toggle a looper transport control (record/play/stop/overdub/undo/once/reverse/half).
  app.post<{ Body: { eid?: number; action?: string; on?: boolean } }>('/preset/looper/control', async (req, reply) => {
    const { eid, action, on } = req.body ?? {};
    try {
      const d = await driver();
      if (!d.looperControl) return unsupported(reply, 'looperControl');
      if (!Number.isFinite(eid as number) || !action) { reply.code(400); return { error: 'eid + action required' }; }
      return await d.looperControl(eid as number, action, on !== false);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // Device-rendered block graph curve for one page slot (EQ/PEQ/filter/comp/LFO/ADSR/modifier/cab/RTA).
  // `slot` is the page's graph index (default 0); the driver answers null when no reply matched.
  app.get<{ Params: { eid: string }; Querystring: { slot?: string } }>('/preset/blocks/:eid/curve', async (req, reply) => {
    const eid = Number(req.params.eid);
    const raw = req.query.slot;
    const slot = raw != null && raw !== '' ? Number(raw) : 0;
    try {
      const d = await driver();
      if (!d.capabilities.telemetry.graphCurves || !d.blockCurve) return unsupported(reply, 'graphCurves');
      if (!Number.isFinite(eid)) { reply.code(400); return { error: 'eid must be a number' }; }
      if (!Number.isInteger(slot) || slot < 0 || slot >= GRAPH_CURVE_SLOTS) {
        reply.code(400); return { error: `slot must be an integer 0..${GRAPH_CURVE_SLOTS - 1}` };
      }
      return await d.blockCurve(eid, slot);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // FC current switch state via the sub-0x01 structured config-selector read (the read FM3-Edit uses on
  // FC-page entry). Returns the decoded current state (category/function/display/color + labels) for one
  // (layout,view,switch), read via the sub-0x1b value channel that tracks param edits (fcReadState).
  app.get<{ Querystring: { layout?: string; view?: string; switch?: string } }>('/fc/state', async (req, reply) => {
    const layout = Number(req.query.layout ?? 0);
    const view = Number(req.query.view ?? 0);
    const sw = Number(req.query.switch ?? 0);
    try {
      const d = await driver();
      if (!d.fcReadState) return unsupported(reply, 'fcLiveRead');
      return await d.fcReadState(layout, view, sw);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });

  // decompressed preset body (hex) — for per-block param-decode RE (offset diffs)
  app.get('/preset/body', async (_req, reply) => {
    try {
      const d = await driver();
      if (!d.presetBodyHex) return unsupported(reply, 'presetDump');
      return await d.presetBodyHex();
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });

  // Validate a firmware .syx (integrity check only, NOT a flasher). Capability firmwareValidate.
  app.post<{ Body: { bytes?: number[] } }>('/firmware/validate', async (req, reply) => fwValidateH(reply, req.body?.bytes));
  // Device/global param write by catalog key (e.g. the AM4's 'amp.gain'). Capability deviceParams.
  app.put<{ Body: { key?: string; value?: number } }>('/device/param', async (req, reply) => deviceParamH(reply, req.body?.key, req.body?.value));

  // bind a modifier slot to a target parameter (writes targetEffectId + targetParam + source on the slot eid)
  app.post<{ Body: { slot: number; targetEffectId: number; targetParam: number; source: number } }>('/mod/bind', async (req, reply) => {
    const b = req.body;
    if (b?.slot == null || b.targetEffectId == null || b.targetParam == null || b.source == null) {
      reply.code(400);
      return { ok: false, error: 'slot, targetEffectId, targetParam, source required' };
    }
    try {
      const d = await driver();
      if (!d.bindModifier) return unsupported(reply, 'modifiers.bind');
      return await d.bindModifier(b.slot, b.targetEffectId, b.targetParam, b.source);
    } catch (e) { reply.code(503); return { ok: false, error: (e as Error).message }; }
  });
  // raw param values for an effect (for FC eid 199 / Modifier eid 3, whose params have no display range)
  app.get<{ Params: { eid: string } }>('/preset/blocks/:eid/raw', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.rawBlock) return unsupported(reply, 'rawBlock');
      return await d.rawBlock(Number(req.params.eid));
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // read specific paramIds via per-pid fn 0x01 GET (FC current state — the 0x1F bulk path doesn't cover FC)
  app.post<{ Params: { eid: string }; Body: { pids: number[] } }>('/preset/blocks/:eid/read', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.readParams) return unsupported(reply, 'readParams');
      return await d.readParams(Number(req.params.eid), req.body?.pids ?? []);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // FC read path: sub 0x1a range-read returning the normalized (0..1) value per pid
  app.post<{ Params: { eid: string }; Body: { pids: number[] } }>('/preset/blocks/:eid/readrange', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.readRange) return unsupported(reply, 'readRange');
      return await d.readRange(Number(req.params.eid), req.body?.pids ?? []);
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });
  // current state of a cab block (mode / per-slot bank + IR + dyna type) for the picker
  app.get<{ Params: { eid: string } }>('/preset/blocks/:eid/cab', async (req, reply) => {
    const d = await driver();
    if (!d.cabState) return unsupported(reply, 'cabState');
    return d.cabState(Number(req.params.eid));
  });

  // per-block meter + swipe-control values for the always-on grid level fill
  app.post<{ Body: { wants?: Record<string, number[]> } }>('/preset/meters', async (req, reply) => {
    try {
      const d = await driver();
      if (!d.meters) return unsupported(reply, 'meters');
      return await d.meters(req.body?.wants ?? {});
    } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });

  // ── DEPRECATED /am4/* aliases (Phase 6 route folding) ─────────────────────────────────────────
  // Each is the SAME unified handler with a param/body shim: `pidLow`→addr, `pidHigh`→paramId,
  // `norm`→{value, continuous:true}, `value`→{value, continuous:false}, `location`→number. They
  // answer with the unified response shape, send Deprecation/Sunset headers, and count into /diag.
  app.get('/am4/grid', async (req, reply) => { deprecated(req, reply); return gridH(reply); });
  app.get('/am4/slots', async (req, reply) => { deprecated(req, reply); return blocksH(reply); });
  app.get<{ Params: { n: string } }>('/am4/presets/:n/name', async (req, reply) => { deprecated(req, reply); return presetNameH(Number(req.params.n)); });
  app.get<{ Params: { pidLow: string } }>('/am4/blocks/:pidLow/params', async (req, reply) => { deprecated(req, reply); return blockParamsH(reply, Number(req.params.pidLow)); });
  app.put<{ Params: { pidLow: string; pidHigh: string }; Body: { norm?: number; value?: number } }>('/am4/blocks/:pidLow/params/:pidHigh', async (req, reply) => {
    deprecated(req, reply);
    const pl = Number(req.params.pidLow), ph = Number(req.params.pidHigh);
    if (req.body?.norm != null) return setParamH(reply, pl, ph, req.body.norm, true);
    if (req.body?.value != null) return setParamH(reply, pl, ph, req.body.value, false);
    reply.code(400); return { error: 'norm or value required' };
  });
  app.get('/am4/presets', async (req, reply) => { deprecated(req, reply); return locationsH(reply); });
  app.put<{ Body: { key?: string; value?: number } }>('/am4/param', async (req, reply) => { deprecated(req, reply); return deviceParamH(reply, req.body?.key, req.body?.value); });
  app.post<{ Body: { pidLow: number; bypassed: boolean } }>('/am4/bypass', async (req, reply) => { deprecated(req, reply); return bypassH(reply, req.body.pidLow, req.body.bypassed); });
  app.post<{ Body: { index: number } }>('/am4/scene', async (req, reply) => { deprecated(req, reply); return sceneSetH(reply, req.body.index); });
  app.post<{ Body: { location: number } }>('/am4/preset', async (req, reply) => { deprecated(req, reply); return presetSelectH(reply, req.body.location); });
  app.post<{ Body: { location?: number } }>('/am4/preset/store', async (req, reply) => {
    deprecated(req, reply);
    if (req.body?.location == null) { reply.code(400); return { error: 'location (0..103) required' }; }
    return presetStoreH(reply, req.body.location);
  });
  app.post<{ Body: { location?: number } }>('/am4/preset/backup', async (req, reply) => { deprecated(req, reply); return backupH(reply, req.body?.location); });
  app.post<{ Body: { bytes?: number[] } }>('/am4/preset/restore', async (req, reply) => { deprecated(req, reply); return restoreH(reply, req.body?.bytes); });
  app.post<{ Body: { bytes?: number[] } }>('/am4/preset/decode', async (req, reply) => {
    deprecated(req, reply);
    const bytes = Array.isArray(req.body?.bytes) ? req.body.bytes : null;
    if (!bytes || !bytes.length) { reply.code(400); return { error: 'POST raw .syx bytes as application/octet-stream, or JSON {bytes:number[]}' }; }
    return decodeH(reply, Uint8Array.from(bytes));
  });
  app.get('/am4/mod/model', async (req, reply) => { deprecated(req, reply); return modModelH(); });
  app.post<{ Body: { bytes?: number[] } }>('/am4/firmware/validate', async (req, reply) => { deprecated(req, reply); return fwValidateH(reply, req.body?.bytes); });

  // ── live event stream (SSE): tuner / tempo / scene / cpu pushes ──
  // Every SSE client gets the same event object: serialise it once, not once per connected client.
  const encodedEvents = new WeakMap<object, string>();
  const encodedEvent = (e: object): string => {
    let s = encodedEvents.get(e);
    if (s === undefined) {
      s = JSON.stringify(e);
      encodedEvents.set(e, s);
    }
    return s;
  };
  app.get('/events', (req, reply) => {
    reply.hijack();
    const raw = reply.raw;
    // hijacked: the CORS plugin's headers are not sent, so apply the same rule here (never `*`)
    const origin = req.headers.origin;
    raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      vary: 'Origin',
      ...(origin && policy.isCorsOrigin(origin) ? { 'access-control-allow-origin': origin } : {})
    });
    raw.write(': connected\n\n');
    const unsub = registry.subscribe((e) => raw.write(`data: ${encodedEvent(e)}\n\n`));
    const hb = setInterval(() => raw.write(': hb\n\n'), 15000);
    req.raw.on('close', () => {
      clearInterval(hb);
      unsub();
    });
  });

  // ── static UI (optional) ──
  // When FORGEFX_STATIC points at a built SPA (Axis), serve it for any non-API GET, with SPA
  // fallback to index.html. Registered as the not-found handler so it never shadows API routes.
  // Used by the desktop app (loads http://localhost:PORT) and headless/Pi single-binary setups.
  // Public (the app-wide hook skips the origin check for unmatched GET/HEAD): it serves build output only.
  // Paths are contained by services/staticFiles.ts (escape or a Windows device name → 404, undecodable →
  // 400; only regular files are opened), and the pages may not be framed by another site (a framed UI
  // would make same-origin calls on a hostile page's behalf). HEAD answers the GET headers, no body.
  const STATIC = process.env.FORGEFX_STATIC;
  if (STATIC) {
    const root = resolve(STATIC);
    const MIME: Record<string, string> = {
      '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
      '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
      '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json', '.wasm': 'application/wasm'
    };
    const index = join(root, 'index.html');
    app.setNotFoundHandler((req, reply) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply.code(404).send({ error: 'not found' });
      const t = staticTarget(root, req.url);
      if (t.kind === 'invalid-url') return reply.code(400).send({ error: 'invalid-url' });
      if (t.kind === 'outside' || t.kind === 'reserved') return reply.code(404).send({ error: 'not found' });
      let file = t.kind === 'file' ? t.path : index;
      let size: number;
      try {
        let st = existsSync(file) ? statSync(file) : null;
        if (!st || !st.isFile()) { file = index; st = existsSync(file) ? statSync(file) : null; }
        if (!st || !st.isFile()) return reply.code(404).send({ error: 'not found' });
        size = st.size;
      } catch { return reply.code(404).send({ error: 'not found' }); }
      reply
        .header('x-frame-options', 'SAMEORIGIN')
        .header('content-security-policy', "frame-ancestors 'self'")
        .type(MIME[extname(file).toLowerCase()] ?? 'application/octet-stream');
      // HEAD: the GET headers (length included) without opening the file
      if (req.method === 'HEAD') return reply.header('content-length', String(size)).send();
      return reply.send(createReadStream(file));
    });
  }

  // ── diagnostic capture (Settings → Debugging → Device diagnostics; capability diagnosticCapture) ──
  // Shared service (services/diagnosticCapture.ts) — the router twin calls the same functions. The upload
  // needs the cloud client, which only exists when AXIS_CLOUD=1 (set below); without it → 503 cloud-disabled.
  const captureOpts: diagnostics.CaptureOptions = { versions: { forgefx: FORGEFX_VERSION } };
  let diagCloud: diagnostics.DiagnosticCaptureCloud | null = null;
  app.get('/diagnostics/capture', () => diagnostics.captureStatus(registry));
  app.post<{ Body: unknown }>('/diagnostics/capture', async (req, reply) => {
    const r = await diagnostics.startCapture(store.defaultStore, registry, req.body, captureOpts);
    reply.code(r.code);
    return r.body;
  });
  app.post('/diagnostics/capture/cancel', () => diagnostics.cancelCapture(registry));
  // the edit-buffer state a run would meet, so the client can ask about unsaved edits before starting
  app.get('/diagnostics/capture/preflight', async (_req, reply) => {
    const r = await diagnostics.capturePreflight(registry);
    reply.code(r.code);
    return r.body;
  });
  app.get('/diagnostics/capture/result', (_req, reply) => {
    const r = diagnostics.captureResult(registry);
    reply.code(r.code);
    return r.body;
  });
  app.post<{ Body: unknown }>('/diagnostics/capture/upload', async (req, reply) => {
    const r = await diagnostics.uploadCapture(registry, diagCloud, req.body);
    reply.code(r.code);
    return r.body;
  });

  // ── cloud sync (GATED: only when AXIS_CLOUD=1; release builds never load supabase-js) ──
  // Every /cloud/* and /remote/* route sits behind the app-wide origin + host policy (no Origin, a loopback
  // origin, the server's own origin or an operator-listed one), so a LAN/Docker UI served by this server keeps
  // working while no other web page can sign this install into an account of its choosing, sign it out, delete
  // the account, switch Remote on, or read who is signed in. Non-browser callers (Electron main, the Remote
  // relay) send no Origin and are unaffected.
  if (process.env.AXIS_CLOUD === '1') {
    const { cloud } = await import('./cloud.js');
    diagCloud = cloud;
    contributionCloud = cloud;
    shareCloud = cloud;
    type Creds = { email: string; password: string };
    app.get('/cloud/status', async () => cloud.status());
    app.post<{ Body: Creds }>('/cloud/register', async (req, reply) => { try { return await cloud.register(req.body.email, req.body.password); } catch (e) { reply.code(400); return { error: (e as Error).message }; } });
    app.post<{ Body: Creds }>('/cloud/login', async (req, reply) => { try { return await cloud.login(req.body.email, req.body.password); } catch (e) { reply.code(401); return { error: (e as Error).message }; } });
    app.post('/cloud/logout', async () => cloud.logout());
    app.post('/cloud/delete-account', async (_req, reply) => { try { return await cloud.deleteAccount(); } catch (e) { reply.code(500); return { error: (e as Error).message }; } });
    app.post<{ Body: { scopes?: { config?: boolean; presets?: boolean } } }>('/cloud/sync', async (req, reply) => { try { return await cloud.sync(req.body?.scopes); } catch (e) { reply.code(503); return { error: (e as Error).message }; } });
    app.get('/cloud/index', async (_req, reply) => { try { return await cloud.cloudIndex(); } catch (e) { reply.code(503); return { error: (e as Error).message }; } });

    // ── shared device-definition profiles (THIRD cache source; services/cloudProfiles.ts) ──
    const profilesCloud = opts.cloudProfiles?.cloud !== undefined ? opts.cloudProfiles.cloud : cloud;
    app.get<{ Querystring: { refresh?: string } }>('/device/cache/cloud', async (req) => cloudProfiles.cloudCacheCheck(
      profilesCloud, store.defaultStore, registry, { refresh: req.query.refresh === '1' || req.query.refresh === 'true' }
    ));
    // the pull (v2 + v1, preview, device check; never relayed by Remote)
    app.post<{ Body: unknown }>('/device/cache/cloud/pull', async (req, reply) => {
      const r = await cloudProfiles.cloudPullRoute(profilesCloud, store.defaultStore, registry, req.body, { app: { forgefx: FORGEFX_VERSION } });
      reply.code(r.code);
      return r.body;
    });
    app.post('/device/cache/cloud/publish', async (_req, reply) => { const r = await cloudProfiles.cloudCachePublish(cloud, store.defaultStore, registry); reply.code(r.code); return r.body; });

    // ── Axis Cloud Remote — host agent (off by default; toggled by the Axis UI) ──
    const { RemoteHost } = await import('./remote.js');
    const remoteHost = new RemoteHost(app, () => cloud.remoteSession(), (fn) => registry.subscribe(fn));
    app.get('/remote/status', async () => remoteHost.status());
    app.post<{ Body: { on?: boolean } }>('/remote/enable', async (req, reply) => {
      try { return await remoteHost.enable(!!req.body?.on); } catch (e) { reply.code(503); return { error: (e as Error).message }; }
    });
  } else {
    app.get('/cloud/status', async () => ({ enabled: false, user: null })); // so Axis can gate its UI without erroring
    app.get('/remote/status', async () => ({ enabled: false, connected: false, userId: null }));
    // same non-erroring gate for the defs prompt ({ enabled: false, available: false }); a test seam may supply a cloud
    app.get<{ Querystring: { refresh?: string } }>('/device/cache/cloud', async (req) => cloudProfiles.cloudCacheCheck(
      opts.cloudProfiles?.cloud ?? null, store.defaultStore, registry, { refresh: req.query.refresh === '1' || req.query.refresh === 'true' }
    ));
    // the pull only when the test seam supplies a cloud (production without AXIS_CLOUD keeps no pull route)
    const seamCloud = opts.cloudProfiles?.cloud ?? null;
    if (seamCloud) {
      app.post<{ Body: unknown }>('/device/cache/cloud/pull', async (req, reply) => {
        const r = await cloudProfiles.cloudPullRoute(seamCloud, store.defaultStore, registry, req.body, { app: { forgefx: FORGEFX_VERSION } });
        reply.code(r.code);
        return r.body;
      });
    }
  }

  // ── telemetry / diagnostics ── status is always served (so Axis gates its UI without erroring). The
  // on-demand "Upload Debug Log" report is INDEPENDENT of live telemetry — it works whenever Supabase is
  // configured, as a per-incident explicit upload, even if the user declined live telemetry.
  app.get('/telemetry/status', async () => telemetryStatus());
  app.post<{ Body: DebugReport }>('/telemetry/report', async (req, reply) => {
    try { return await uploadDebugReport(req.body ?? {}); } catch (e) { reply.code(503); return { error: (e as Error).message }; }
  });

  return app;
}
