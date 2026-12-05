import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  filterTrailing24h,
  parseFirmsCsv,
} from 'gods-eye-view/sources/firms-csv';
import { terrainHeightsProxy } from 'gods-eye-view/server/providers/terrain';
import { tomtomProxy } from 'gods-eye-view/server/providers/traffic';
import { firmsProxy } from 'gods-eye-view/server/providers/firms';
import { gbfsProxy } from 'gods-eye-view/server/providers/gbfs';
import {
  aemetBeachesProxy,
  aemetEnvironmentalProxy,
  aemetFireRiskProxy,
  aemetForecastProxy,
  aemetLightningProxy,
  aemetSeaSurfaceTempProxy,
  aemetStationsProxy,
  aemetUvIndexProxy,
  aemetWarningsProxy,
} from '../../server/providers/weather.js';
import { localProviderPlugins } from '../../server/providers/local.js';
import { makeFixtureRoot } from './fixtureRoot.mjs';
import { turns, until } from '../testSupport/until.mjs';

const nominatimStorageDir = await makeFixtureRoot(
  'gev-environment-composition-',
);
test.after(() => fsp.rm(nominatimStorageDir, { recursive: true, force: true }));

function install(plugin, hook = 'configureServer') {
  const routes = new Map();
  assert.equal(typeof plugin[hook], 'function', `${hook} is available`);
  plugin[hook]({
    middlewares: {
      use(route, handler) {
        routes.set(route, handler);
      },
    },
  });
  assert.equal(routes.size, 1);
  return async (url = '/', method = 'GET', headers = {}) => {
    const res = {
      headersSent: false,
      headers: {},
      set statusCode(status) {
        this.status = status;
      },
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      writeHead(status, headers) {
        Object.assign(this, { status, headers, headersSent: true });
      },
      end(body) {
        this.body = body;
      },
    };
    await [...routes.values()][0]({ url, method, headers, socket: {} }, res);
    return res;
  };
}
function isolate(t, env = {}) {
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  t.mock.method(fsp, 'readFile', async () => {
    throw Error('no disk cache');
  });
  t.mock.method(fsp, 'stat', async () => {
    throw Error('no disk cache');
  });
  t.mock.method(fsp, 'mkdir', async () => {});
  t.mock.method(fsp, 'writeFile', async () => {});
  t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
  t.mock.method(console, 'warn', () => {});
}
const json = (res) => JSON.parse(res.body);

/** A response that streams 1 MiB chunks of `text` well past every cap, then ends. */
function oversizedResponse(text) {
  const state = { pulled: 0, cancelled: false };
  const chunk = new TextEncoder().encode(
    text.repeat(Math.ceil((1 << 20) / text.length)),
  );
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (++state.pulled > 40) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  return { response, state };
}

test('standalone composition mounts every extracted provider exactly once without acquisition', (t) => {
  t.mock.method(globalThis, 'fetch', () => {
    throw Error('construction must not fetch');
  });
  const plugins = localProviderPlugins({ nominatimStorageDir });
  for (const factory of [
    terrainHeightsProxy,
    tomtomProxy,
    firmsProxy,
    gbfsProxy,
    aemetStationsProxy,
    aemetWarningsProxy,
    aemetForecastProxy,
    aemetLightningProxy,
    aemetFireRiskProxy,
    aemetUvIndexProxy,
    aemetSeaSurfaceTempProxy,
    aemetBeachesProxy,
    aemetEnvironmentalProxy,
  ])
    assert.equal(plugins.filter((p) => p.name === factory().name).length, 1);
});

test('terrain middleware bounds missing points and reconstructs repeated/reordered requests from cache', async (t) => {
  isolate(t);
  let calls = 0;
  const sizes = [];
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.origin, 'https://terrain.reearth.land');
    const points = url.searchParams
      .get('points')
      .split(';')
      .map((p) => p.split(',').map(Number));
    sizes.push(points.length);
    return Response.json({
      results: points.map(([lon]) => ({ ellipsoid: lon + 100 })),
    });
  });
  const request = install(terrainHeightsProxy());
  const points = Array.from({ length: 64 }, (_, i) => `${i / 100},1`);
  const res = await request('/?points=' + points.join(';'));
  assert.equal(res.status, 200);
  assert.deepEqual(sizes, [64]);
  const reordered = await request('/?points=0.63,1;0,1;0.63,1');
  assert.deepEqual(json(reordered), {
    results: [{ ellipsoid: 100.63 }, { ellipsoid: 100 }, { ellipsoid: 100.63 }],
  });
  // One bounded batch; the reordered request is fully cached.
  assert.equal(calls, 1);
  assert.equal((await request('/?points=invalid')).status, 400);
  assert.equal(
    (await request('/?points=' + Array(2001).fill('0,1').join(';'))).status,
    413,
  );
  // Rejected requests add no upstream calls.
  assert.equal(calls, 1);
});

test('terrain middleware migrates valid legacy disk points without fabricating omitted heights', async (t) => {
  isolate(t);
  t.mock.method(fsp, 'readFile', async () =>
    JSON.stringify({
      '1,2;3,4': { at: Date.now(), results: [{ ellipsoid: 77 }] },
    }),
  );
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    assert.equal(new URL(raw).searchParams.get('points'), '3.00000,4.00000');
    return Response.json({ results: [{ ellipsoid: 88 }] });
  });
  const res = await install(terrainHeightsProxy())('/?points=3,4;1,2');
  assert.deepEqual(json(res), {
    results: [{ ellipsoid: 88 }, { ellipsoid: 77 }],
  });
  assert.equal(calls, 1);
});

test('traffic middleware preserves keyless mode, caching, stale budget fallback and UTC rollover', async (t) => {
  isolate(t, { TOMTOM_API_KEY: '', TOMTOM_DAILY_TILE_BUDGET: '1' });
  let now = Date.UTC(2026, 8, 12, 12);
  const fetchedAt = String(now);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    assert.equal(new URL(raw).searchParams.get('key'), 'fixture-key');
    return new Response(new Uint8Array([1, 2, 3]));
  });
  const request = install(tomtomProxy());
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal((await request('/flow/8/1/1.pbf')).status, 503);
  assert.equal((await request('/flow/7/1/1.pbf')).status, 400);
  assert.equal(calls, 0);
  process.env.TOMTOM_API_KEY = 'fixture-key';
  assert.equal(
    (await request('/flow/8/1/1.pbf')).headers['x-tomtom-cache'],
    'MISS',
  );
  assert.equal(
    (await request('/flow/8/1/1.pbf')).headers['x-tomtom-cache'],
    'HIT',
  );
  assert.equal(json(await request('/status')).dailyCount, 1);
  assert.equal(calls, 1);
  now += 120001;
  const staleTile = await request('/flow/8/1/1.pbf');
  assert.equal(staleTile.headers['x-tomtom-cache'], 'STALE-BUDGET');
  // The stale copy still says when TomTom produced it.
  assert.equal(staleTile.headers['x-tomtom-fetched-at'], fetchedAt);
  assert.equal((await request('/flow/8/2/1.pbf')).status, 429);
  assert.equal(calls, 1);
  now += 86400000;
  assert.equal(json(await request('/status')).dailyCount, 0);
  assert.equal(
    (await request('/flow/8/1/1.pbf')).headers['x-tomtom-cache'],
    'MISS',
  );
  assert.equal(calls, 2);
});

test('traffic refuses cross-site requests in dev and preview before spending the TomTom budget', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'fixture-key', TOMTOM_DAILY_TILE_BUDGET: '3' });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(new Uint8Array([1, 2, 3]));
  });
  const host = 'localhost:5173';
  const refused = [
    { host, 'sec-fetch-site': 'cross-site' }, // <img src> from any web page
    { host, 'sec-fetch-site': 'same-site' },
    { host, origin: 'https://evil.example' }, // fetch from another page
    { host, origin: 'null' }, // sandboxed frame
    { host, 'x-forwarded-for': '203.0.113.9' }, // through a proxy
  ];
  for (const [mode, hook] of [
    ['dev', 'configureServer'],
    ['preview', 'configurePreviewServer'],
  ]) {
    const request = install(tomtomProxy(), hook);
    // Each refused shape asks for distinct uncached tiles: without the gate
    // every one would be a billed attempt counted against the daily budget.
    let x = 0;
    for (const headers of refused)
      for (let i = 0; i < 2; i++) {
        const res = await request(`/flow/16/${x++}/0.pbf`, 'GET', headers);
        assert.equal(res.status, 403, `${mode}: ${JSON.stringify(headers)}`);
      }
    assert.equal(
      (await request('/status', 'GET', refused[0])).status,
      403,
      `${mode}: status is gated too`,
    );
    assert.equal(
      calls,
      mode === 'dev' ? 0 : 2,
      `${mode}: no refused upstream work`,
    );
    const app = { host, 'sec-fetch-site': 'same-origin' };
    assert.equal(json(await request('/status', 'GET', app)).dailyCount, 0);
    // The app itself and loopback tools (no browser headers) still get tiles.
    const tile = await request('/flow/8/1/1.pbf', 'GET', app);
    assert.equal(tile.status, 200);
    assert.equal(tile.headers['x-tomtom-cache'], 'MISS');
    assert.equal((await request('/flow/8/2/1.pbf')).status, 200);
    assert.equal(
      (
        await request('/flow/8/1/1.pbf', 'GET', {
          host,
          origin: `http://${host}`,
        })
      ).headers['x-tomtom-cache'],
      'HIT',
    );
    assert.equal(calls, mode === 'dev' ? 2 : 4);
  }
});

test('traffic falls back to the Orbis flow endpoint when TomTom refuses the key on the TomTom Maps one', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'orbis-only', TOMTOM_DAILY_TILE_BUDGET: '' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (raw, init = {}) => {
    const url = new URL(raw);
    const orbis = url.pathname.startsWith('/maps/orbis/');
    calls.push(orbis ? 'orbis' : 'legacy');
    if (orbis) {
      assert.match(
        url.pathname,
        /^\/maps\/orbis\/traffic\/flow\/vector\/tile\/8\/[12]\/1$/,
        'no .pbf suffix or flow style on Orbis',
      );
      assert.equal(url.searchParams.get('apiVersion'), '2');
      assert.equal(url.searchParams.get('key'), null);
      assert.equal(init.headers['TomTom-Api-Key'], 'orbis-only');
      return new Response(new Uint8Array([4, 5, 6]));
    }
    assert.equal(url.pathname, '/traffic/map/4/tile/flow/relative/8/1/1.pbf');
    assert.equal(url.searchParams.get('key'), 'orbis-only');
    return Response.json(
      { detailedError: { code: 'Forbidden' } },
      { status: 403 },
    );
  });
  const request = install(tomtomProxy());
  const first = await request('/flow/8/1/1.pbf');
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-tomtom-cache'], 'MISS');
  assert.deepEqual([...first.body], [4, 5, 6]);
  assert.deepEqual(calls, ['legacy', 'orbis']);
  // Both attempts were real upstream requests.
  assert.equal(json(await request('/status')).dailyCount, 2);
  // The working endpoint is remembered: no second 403 per tile.
  calls.length = 0;
  process.env.TOMTOM_API_KEY = 'orbis-only';
  assert.equal((await request('/flow/8/2/1.pbf')).status, 200);
  assert.deepEqual(calls, ['orbis']);
  // A new key starts over on the TomTom Maps endpoint.
  calls.length = 0;
  process.env.TOMTOM_API_KEY = 'another-key';
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls.push(
      new URL(raw).pathname.startsWith('/maps/orbis/') ? 'orbis' : 'legacy',
    );
    return new Response(new Uint8Array([7]));
  });
  assert.equal((await request('/flow/8/3/1.pbf')).status, 200);
  assert.deepEqual(calls, ['legacy']);
});

test('traffic names a key both TomTom flow endpoints refuse and stops spending the budget on it', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'refused', TOMTOM_DAILY_TILE_BUDGET: '' });
  let now = Date.UTC(2026, 10, 20, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  let status = 403;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return status === 200
      ? new Response(new Uint8Array([1]))
      : new Response('{}', { status });
  });
  const request = install(tomtomProxy());
  const refused = await request('/flow/8/1/1.pbf');
  assert.equal(refused.status, 403);
  assert.deepEqual(json(refused), { error: 'key_rejected' });
  assert.equal(calls, 2, 'one attempt per endpoint');
  // Other tiles answer from the verdict, without asking TomTom again.
  for (const x of [2, 3, 4])
    assert.deepEqual(json(await request(`/flow/8/${x}/1.pbf`)), {
      error: 'key_rejected',
    });
  assert.equal(calls, 2);
  const state = json(await request('/status'));
  assert.equal(state.hasKey, true);
  assert.equal(state.dailyCount, 2);
  // The verdict expires, so a key fixed at TomTom recovers without a restart.
  now += 5 * 60_000 + 1;
  status = 200;
  assert.equal((await request('/flow/8/1/1.pbf')).status, 200);
  // A replaced key is tried at once.
  status = 403;
  now += 120_001;
  assert.equal((await request('/flow/8/5/1.pbf')).status, 403);
  process.env.TOMTOM_API_KEY = 'replacement';
  status = 200;
  assert.equal((await request('/flow/8/6/1.pbf')).status, 200);
});

test('traffic lets one tile settle the endpoint while concurrent first tiles wait', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'orbis-only', TOMTOM_DAILY_TILE_BUDGET: '' });
  const calls = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const orbis = new URL(raw).pathname.startsWith('/maps/orbis/');
    calls.push(orbis ? 'orbis' : 'legacy');
    await gate;
    return orbis
      ? new Response(new Uint8Array([1]))
      : new Response('{}', { status: 403 });
  });
  const request = install(tomtomProxy());
  const tiles = [1, 2, 3, 4, 5, 6, 7, 8].map((x) =>
    request(`/flow/8/${x}/1.pbf`),
  );
  await until(() => calls.length > 0);
  await turns();
  assert.deepEqual(calls, ['legacy'], 'only the probe asks TomTom');
  release();
  const answers = await Promise.all(tiles);
  assert.ok(answers.every((res) => res.status === 200));
  // One legacy 403, then the probe's Orbis tile and one Orbis tile per waiter.
  assert.deepEqual(calls, ['legacy', ...Array(8).fill('orbis')]);
});

test('traffic answers concurrent tiles of a refused key from one probe', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'refused', TOMTOM_DAILY_TILE_BUDGET: '' });
  let now = Date.UTC(2026, 10, 20, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('{}', { status: 403 });
  });
  const request = install(tomtomProxy());
  const burst = async () =>
    Promise.all([1, 2, 3, 4, 5, 6].map((x) => request(`/flow/8/${x}/1.pbf`)));
  for (const res of await burst())
    assert.deepEqual(json(res), { error: 'key_rejected' });
  assert.equal(calls, 2, 'one attempt per endpoint for the whole burst');
  // The verdict expires: the next burst probes once more, not once per tile.
  now += 5 * 60_000 + 1;
  await burst();
  assert.equal(calls, 4);
});

test('traffic tiles that waited for the probe stay within the daily budget', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'orbis-only', TOMTOM_DAILY_TILE_BUDGET: '4' });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    return new URL(raw).pathname.startsWith('/maps/orbis/')
      ? new Response(new Uint8Array([1]))
      : new Response('{}', { status: 403 });
  });
  const request = install(tomtomProxy());
  const answers = await Promise.all(
    [1, 2, 3, 4, 5, 6, 7, 8].map((x) => request(`/flow/8/${x}/1.pbf`)),
  );
  // The probe takes two requests, so two of the seven waiters get a tile.
  assert.equal(calls, 4);
  assert.equal(answers.filter((res) => res.status === 200).length, 3);
  assert.equal(json(await request('/status')).dailyCount, 4);
});

test('traffic tiles waiting on a probe that fails do not each ask TomTom', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'fixture-key', TOMTOM_DAILY_TILE_BUDGET: '' });
  let calls = 0;
  let status = 500;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return status === 200
      ? new Response(new Uint8Array([1]))
      : new Response('', { status });
  });
  const request = install(tomtomProxy());
  const answers = await Promise.all(
    [1, 2, 3, 4, 5, 6].map((x) => request(`/flow/8/${x}/1.pbf`)),
  );
  assert.ok(answers.every((res) => res.status === 502));
  assert.equal(calls, 1);
  // The next request probes again.
  status = 200;
  assert.equal((await request('/flow/8/2/1.pbf')).status, 200);
});

test('traffic skips the fallback request once the daily budget is spent', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'orbis-only', TOMTOM_DAILY_TILE_BUDGET: '1' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls.push(
      new URL(raw).pathname.startsWith('/maps/orbis/') ? 'orbis' : 'legacy',
    );
    return new Response('{}', { status: 403 });
  });
  const request = install(tomtomProxy());
  const res = await request('/flow/8/1/1.pbf');
  assert.deepEqual(calls, ['legacy']);
  assert.equal(res.status, 502);
  assert.equal(json(await request('/status')).dailyCount, 1);
});

test('traffic keeps an ordinary upstream failure on one endpoint and reports it as upstream', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'fixture-key', TOMTOM_DAILY_TILE_BUDGET: '' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls.push(
      new URL(raw).pathname.startsWith('/maps/orbis/') ? 'orbis' : 'legacy',
    );
    return new Response('', { status: 500 });
  });
  const request = install(tomtomProxy());
  const res = await request('/flow/8/1/1.pbf');
  assert.equal(res.status, 502);
  assert.deepEqual(json(res), { error: 'upstream' });
  assert.deepEqual(calls, ['legacy']);
});

test('traffic middleware answers 502 to an oversized tile without caching it', async (t) => {
  isolate(t, { TOMTOM_API_KEY: 'fixture-key', TOMTOM_DAILY_TILE_BUDGET: '' });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async () => {
    const oversized = oversizedResponse('\x01');
    bodies.push(oversized.state);
    return oversized.response;
  });
  const request = install(tomtomProxy());
  const first = await request('/flow/8/1/1.pbf');
  assert.equal(first.status, 502);
  assert.equal(bodies[0].cancelled, true);
  assert.ok(bodies[0].pulled <= 9, 'reading stops at the 8 MiB cap');
  assert.ok(
    !fsp.writeFile.mock.calls.some(({ arguments: [file] }) =>
      String(file).endsWith('.pbf'),
    ),
    'no tile reached the disk cache',
  );
  assert.equal((await request('/flow/8/1/1.pbf')).status, 502);
  assert.equal(bodies.length, 2, 'nothing was cached in memory');
});

test('FIRMS retains a large successful source during partial failure and filters stale data at serve time', async (t) => {
  isolate(t, { FIRMS_MAP_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const header = 'latitude,longitude,acq_date,acq_time,confidence,frp\n';
  const csv = header + '30,-97,2026-09-12,1200,h,10\n'.repeat(130001);
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'firms.modaps.eosdis.nasa.gov');
    if (url.pathname.includes('mapkey_status'))
      return Response.json({
        current_transactions: 3,
        transaction_limit: 5000,
      });
    return url.pathname.includes('VIIRS_NOAA20')
      ? new Response(csv)
      : new Response('offline', { status: 503 });
  });
  const request = install(firmsProxy());
  assert.equal((await request()).status, 503);
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.FIRMS_MAP_KEY = 'fixture-key';
  const first = json(await request());
  assert.equal(first.count, 130001);
  assert.equal(first.sources.filter((s) => s.ok).length, 1);
  assert.equal(calls, 3);
  assert.equal(json(await request()).count, 130001);
  assert.equal(calls, 3);
  assert.deepEqual(json(await request('/status')).transactions, {
    used: 3,
    limit: 5000,
  });
  now += 25 * 3600000;
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('offline', { status: 503 }),
  );
  const stale = json(await request());
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 0);
});

test('AEMET decodes ISO-8859-15 station names, dedups trailing hourly rows, and caches across the TTL', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  // The real API serves this second response as ISO-8859-15/latin1 — encode
  // the fixture the same way so decoding it wrong (e.g. as UTF-8) would
  // actually mangle "VANDELLÓS" and fail the assertion below, not pass by
  // accident on ASCII-only fixture data.
  const rows = [
    {
      idema: '0002I',
      lat: 40.95806,
      lon: 0.871385,
      alt: 32,
      ubi: 'VANDELLÓS',
      fint: '2026-09-12T11:00:00+0000',
      ta: 20,
    },
    {
      idema: '0002I',
      lat: 40.95806,
      lon: 0.871385,
      alt: 32,
      ubi: 'VANDELLÓS',
      fint: '2026-09-12T12:00:00+0000',
      ta: 24,
    },
  ];
  const datosBuffer = Buffer.from(JSON.stringify(rows), 'latin1');
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/datos-fixture')) {
      return new Response(datosBuffer, {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/datos-fixture',
    });
  });
  const request = install(aemetStationsProxy());
  assert.equal((await request()).status, 503);
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = json(await request());
  assert.equal(
    first.count,
    1,
    'two trailing hourly rows for the same station dedup to one',
  );
  assert.equal(
    first.stations[0].name,
    'VANDELLÓS',
    'ISO-8859-15 decodes correctly, not as mangled UTF-8',
  );
  assert.equal(
    first.stations[0].temperatureC,
    24,
    'the later fint wins the dedup',
  );
  assert.equal(calls, 2, 'one envelope fetch + one datos fetch');

  assert.equal(json(await request()).count, 1);
  assert.equal(
    calls,
    2,
    'within TTL: served from cache, no new upstream calls',
  );

  now += 21 * 60_000; // past the 20-minute TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = json(await request());
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 1, 'stale cache beats an empty layer');
});

/** Build a minimal (uncompressed) POSIX tar buffer from {name, content} entries. */
function buildTestTar(files) {
  const BLOCK = 512;
  const chunks = [];
  for (const { name, content } of files) {
    const header = Buffer.alloc(BLOCK);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'utf8');
    header.write('0000000\0', 108, 8, 'utf8');
    header.write('0000000\0', 116, 8, 'utf8');
    header.write(
      `${content.length.toString(8).padStart(11, '0')}\0`,
      124,
      12,
      'utf8',
    );
    header.write('00000000000\0', 136, 12, 'utf8');
    header.write('        ', 148, 8, 'utf8');
    header[156] = '0'.charCodeAt(0);
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');
    chunks.push(header);
    const body = Buffer.from(content, 'utf8');
    chunks.push(body);
    const pad = (BLOCK - (body.length % BLOCK)) % BLOCK;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

function capAlertFixture({
  geocode,
  name,
  level,
  event,
  phenomenon,
  onset,
  expires,
}) {
  return `<alert><info>
    <language>es-ES</language>
    <event>${event}</event>
    <eventCode><valueName>AEMET-Meteoalerta fenomeno</valueName><value>${phenomenon}</value></eventCode>
    <onset>${onset}</onset>
    <expires>${expires}</expires>
    <description>Descripción de prueba con eñe y acentos: Almería.</description>
    <parameter><valueName>AEMET-Meteoalerta nivel</valueName><value>${level}</value></parameter>
    <area>
      <areaDesc>${name}</areaDesc>
      <polygon>1,1 2,2 3,3 1,1</polygon>
      <geocode><valueName>AEMET-Meteoalerta zona</valueName><value>${geocode}</value></geocode>
    </area>
  </info></alert>`;
}

test('AEMET warnings decodes UTF-8 CAP XML from a tar archive, suppresses verde, and caches across the TTL', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  // Real AEMET CAP text is UTF-8 (the reverse of the stations feed) —
  // encoding this fixture as UTF-8 and asserting the accented text round-
  // trips catches a latin1 regression the same way the stations test above
  // catches the opposite one.
  const tar = buildTestTar([
    {
      name: 'verde.xml',
      content: capAlertFixture({
        geocode: '000000',
        name: 'Everywhere',
        level: 'verde',
        event: 'Aviso verde',
        phenomenon: 'AT;Temperaturas máximas',
        onset: '2026-09-12T00:00:00+00:00',
        expires: '2099-01-01T00:00:00+00:00',
      }),
    },
    {
      name: 'amarillo.xml',
      content: capAlertFixture({
        geocode: '659101',
        name: 'Almería',
        level: 'amarillo',
        event: 'Aviso de vientos de nivel amarillo',
        phenomenon: 'VI;Vientos',
        onset: '2026-09-12T00:00:00+00:00',
        expires: '2099-01-01T00:00:00+00:00',
      }),
    },
    {
      name: 'expired.xml',
      content: capAlertFixture({
        geocode: '999999',
        name: 'Ya pasado',
        level: 'rojo',
        event: 'Aviso ya expirado',
        phenomenon: 'PR;Lluvias',
        onset: '2020-01-01T00:00:00+00:00',
        expires: '2020-01-02T00:00:00+00:00',
      }),
    },
  ]);
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/warnings-datos-fixture')) {
      return new Response(tar, {
        headers: { 'content-type': 'application/x-gtar;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/warnings-datos-fixture',
    });
  });
  const request = install(aemetWarningsProxy());
  assert.equal((await request()).status, 503);
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = json(await request());
  assert.equal(
    first.count,
    1,
    'verde and the expired rojo are both suppressed — only the live amarillo zone remains',
  );
  assert.equal(first.zones[0].geocode, '659101');
  assert.equal(
    first.zones[0].name,
    'Almería',
    'UTF-8 decodes correctly, not as mangled latin1',
  );
  assert.equal(first.zones[0].level, 'amarillo');
  assert.match(
    first.zones[0].phenomena[0].description,
    /Almería/,
    'accented description text round-trips',
  );
  assert.equal(calls, 2, 'one envelope fetch + one datos (tar) fetch');

  assert.equal(json(await request()).count, 1);
  assert.equal(
    calls,
    2,
    'within TTL: served from cache, no new upstream calls',
  );

  now += 13 * 60_000; // past the 12-minute TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = json(await request());
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 1, 'stale cache beats an empty layer');
});

test('AEMET forecast resolves lat/lon to the nearest municipio, filters to upcoming Madrid-time hours, and caches both layers independently', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  // 2026-09-12T12:00:00Z is CEST (+2) → 14:00 in Madrid. Fixture hours are
  // chosen straddling that boundary so the Madrid-civil-time filter (not the
  // test process's own timezone) is what's actually being exercised.
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;

  const madridMunicipioRaw = {
    id: 'id28079',
    id_old: '28001',
    nombre: 'Madrid',
    capital: 'Madrid',
    latitud_dec: '40.4168',
    longitud_dec: '-3.7038',
    altitud: '667',
    num_hab: '3223334',
  };
  const municipiosBuffer = Buffer.from(
    JSON.stringify([madridMunicipioRaw]),
    'latin1',
  );
  const hourlyForecastRaw = [
    {
      id: '28079',
      nombre: 'Madrid',
      provincia: 'Madrid',
      elaborado: '2026-09-12T13:00:00',
      prediccion: {
        dia: [
          {
            fecha: '2026-09-12T00:00:00',
            // "13" is already past 14:00 Madrid time — must be filtered out.
            temperatura: [
              { value: '24', periodo: '13' },
              { value: '25', periodo: '14' },
              { value: '26', periodo: '15' },
            ],
            estadoCielo: [
              { value: '11', periodo: '14', descripcion: 'Despejado' },
              { value: '11', periodo: '15', descripcion: 'Despejado' },
            ],
            precipitacion: [
              { value: '0', periodo: '14' },
              { value: '0', periodo: '15' },
            ],
            vientoAndRachaMax: [
              { direccion: ['NE'], velocidad: ['10'], periodo: '14' },
              { direccion: ['NE'], velocidad: ['12'], periodo: '15' },
            ],
          },
        ],
      },
    },
  ];
  const forecastBuffer = Buffer.from(
    JSON.stringify(hourlyForecastRaw),
    'latin1',
  );

  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/municipios-datos-fixture')) {
      return new Response(municipiosBuffer, {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/forecast-datos-fixture')) {
      return new Response(forecastBuffer, {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    if (url.pathname.includes('/maestro/municipios')) {
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/municipios-datos-fixture',
      });
    }
    assert.ok(
      url.pathname.endsWith('/municipio/horaria/28079'),
      `unexpected forecast municipio in ${url.pathname}`,
    );
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/forecast-datos-fixture',
    });
  });

  const request = install(aemetForecastProxy());
  assert.equal((await request('/?lat=40.42&lon=-3.70')).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  assert.equal(
    (await request('/?lat=999&lon=-3.70')).status,
    400,
    'out-of-range lat',
  );
  assert.equal(
    (await request('/?lat=abc&lon=-3.70')).status,
    400,
    'non-numeric lat',
  );
  assert.equal(calls, 0, 'bad requests never reach upstream');

  const first = json(await request('/?lat=40.42&lon=-3.70'));
  assert.equal(first.municipio.id, '28079');
  assert.equal(first.municipio.name, 'Madrid');
  assert.equal(
    calls,
    4,
    'municipios envelope + datos, forecast envelope + datos',
  );
  assert.deepEqual(
    first.hours.map((h) => h.hour),
    [14, 15],
    'hour 13 is already past 14:00 Madrid time',
  );
  assert.equal(first.hours[0].temperatureC, 25);
  assert.equal(first.hours[0].windDirection, 'NE');
  assert.equal(first.stale, false);

  const second = json(await request('/?lat=40.42&lon=-3.70'));
  assert.equal(second.municipio.id, '28079');
  assert.equal(
    calls,
    4,
    'within both TTLs: municipio table and forecast both served from cache',
  );

  const status = json(await request('/status'));
  assert.equal(status.hasKey, true);
  assert.equal(status.municipiosLoaded, 1);
  assert.equal(status.cachedForecastCount, 1);

  now += 46 * 60_000; // past the forecast's 45-minute TTL, well within the municipio table's 24h TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = json(await request('/?lat=40.42&lon=-3.70'));
  assert.equal(stale.stale, true);
  assert.equal(
    stale.municipio.id,
    '28079',
    'the municipio lookup itself needed no re-fetch — stale forecast beats no forecast',
  );
  assert.deepEqual(
    stale.hours.map((h) => h.hour),
    [14, 15],
  );
});

test('AEMET lightning passes the binary GIF through unmodified, TTLs at 6h, and caches memory-only', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  // A real GIF87a header (magic bytes) — enough to prove the proxy never
  // touches or reinterprets the bytes, just forwards them.
  const gifFixture = Buffer.from('47494638376180028001', 'hex');
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/lightning-datos-fixture')) {
      return new Response(gifFixture, {
        headers: { 'content-type': 'image/gif;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/lightning-datos-fixture',
    });
  });
  const request = install(aemetLightningProxy());
  assert.equal((await request()).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(
    first.headers['Content-Type'],
    'image/gif',
    'charset param stripped, bytes untouched',
  );
  assert.ok(
    Buffer.from(first.body).equals(gifFixture),
    'the GIF bytes pass through byte-for-byte',
  );
  assert.equal(calls, 2, 'one envelope fetch + one datos fetch');

  const second = await request();
  assert.equal(
    calls,
    2,
    'within the 6h TTL: served from memory cache, no new upstream calls',
  );
  assert.ok(Buffer.from(second.body).equals(gifFixture));

  const status = json(await request('/status'));
  assert.equal(status.hasKey, true);
  assert.equal(status.contentType, 'image/gif');
  assert.equal(status.stale, false);

  now += 6 * 3600_000 + 60_000; // past the 6-hour TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = await request();
  assert.equal(stale.status, 200, 'stale cache beats an error');
  assert.ok(Buffer.from(stale.body).equals(gifFixture));
  assert.equal(json(await request('/status')).stale, true);
});

test('AEMET sea-surface-temperature passes the binary GIF through unmodified, TTLs at 6h, and caches memory-only', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  // A real GIF87a header (magic bytes) — enough to prove the proxy never
  // touches or reinterprets the bytes, just forwards them.
  const gifFixture = Buffer.from('47494638376180028001', 'hex');
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/sea-surface-temp-datos-fixture')) {
      return new Response(gifFixture, {
        headers: { 'content-type': 'image/gif;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/sea-surface-temp-datos-fixture',
    });
  });
  const request = install(aemetSeaSurfaceTempProxy());
  assert.equal((await request()).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(
    first.headers['Content-Type'],
    'image/gif',
    'charset param stripped, bytes untouched',
  );
  assert.ok(
    Buffer.from(first.body).equals(gifFixture),
    'the GIF bytes pass through byte-for-byte',
  );
  assert.equal(calls, 2, 'one envelope fetch + one datos fetch');

  const second = await request();
  assert.equal(
    calls,
    2,
    'within the 6h TTL: served from memory cache, no new upstream calls',
  );
  assert.ok(Buffer.from(second.body).equals(gifFixture));

  const status = json(await request('/status'));
  assert.equal(status.hasKey, true);
  assert.equal(status.contentType, 'image/gif');
  assert.equal(status.stale, false);

  now += 6 * 3600_000 + 60_000; // past the 6-hour TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = await request();
  assert.equal(stale.status, 200, 'stale cache beats an error');
  assert.ok(Buffer.from(stale.body).equals(gifFixture));
  assert.equal(json(await request('/status')).stale, true);
});

test('AEMET fire-risk falls back from estimado to previsto day 1 when "today" has no published map, and caches memory-only at 3h', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  // A real PNG header — enough to prove the proxy never touches or
  // reinterprets the bytes, just forwards them.
  const pngFixture = Buffer.from('89504e470d0a1a0a', 'hex');
  let estimadoAvailable = false;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/fire-risk-datos-fixture')) {
      return new Response(pngFixture, {
        headers: { 'content-type': 'image/png' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    if (url.pathname.includes('/mapasriesgo/estimado/area/p')) {
      // Confirmed live: "today" can genuinely have no published product yet.
      if (!estimadoAvailable)
        return Response.json({
          estado: 404,
          descripcion: 'No hay datos que satisfagan esos criterios',
        });
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/fire-risk-datos-fixture',
      });
    }
    assert.ok(
      url.pathname.includes('/mapasriesgo/previsto/dia/1/area/p'),
      `unexpected path ${url.pathname}`,
    );
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/fire-risk-datos-fixture',
    });
  });
  const request = install(aemetFireRiskProxy());
  assert.equal((await request()).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.headers['Content-Type'], 'image/png');
  assert.ok(Buffer.from(first.body).equals(pngFixture));
  assert.equal(
    calls,
    3,
    'estimado envelope (404) + previsto envelope + previsto datos',
  );
  assert.equal(json(await request('/status')).source, 'previsto-1');

  const callsAfterFirst = calls;
  await request();
  assert.equal(
    calls,
    callsAfterFirst,
    'within the 3h TTL: served from memory cache, no new upstream calls',
  );

  now += 3 * 3600_000 + 60_000; // past the 3-hour TTL
  estimadoAvailable = true; // AEMET has since published today's map
  const refreshed = await request();
  assert.equal(refreshed.status, 200);
  assert.equal(
    json(await request('/status')).source,
    'estimado',
    'picks up estimado again once it exists, not stuck on the fallback',
  );

  now += 3 * 3600_000 + 60_000;
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = await request();
  assert.equal(stale.status, 200, 'stale cache beats an error');
  assert.equal(json(await request('/status')).stale, true);
});

test('AEMET UV-index joins each city to its municipio coordinates, drops unmatched cities, and caches memory-only at 3h', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 12, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const municipiosRaw = [
    {
      id: 'id28079',
      nombre: 'Madrid',
      capital: 'Madrid',
      latitud_dec: '40.4168',
      longitud_dec: '-3.7038',
      altitud: '667',
      num_hab: '3223334',
    },
  ];
  const uviRaw = {
    FECHA_ELABORACION: '2026-09-12T03:52:02',
    FECHA_VALIDEZ: '2026-09-12T12:00:00',
    CIUDAD: [
      { id: '28079', valor: 'Madrid', uv: '8', canarias: '0' },
      // No matching municipio for this one — must be dropped, not fabricated a position.
      { id: '99999', valor: 'Nowhere', uv: '3', canarias: '0' },
    ],
  };
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/municipios-datos-fixture')) {
      return new Response(
        Buffer.from(JSON.stringify(municipiosRaw), 'latin1'),
        { headers: { 'content-type': 'text/plain;charset=ISO-8859-15' } },
      );
    }
    if (url.pathname.endsWith('/uvi-datos-fixture')) {
      return new Response(Buffer.from(JSON.stringify(uviRaw), 'latin1'), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    if (url.pathname.includes('/maestro/municipios')) {
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/municipios-datos-fixture',
      });
    }
    assert.ok(
      url.pathname.endsWith('/uvi/0'),
      `unexpected path ${url.pathname}`,
    );
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/uvi-datos-fixture',
    });
  });
  const request = install(aemetUvIndexProxy());
  assert.equal((await request()).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = json(await request());
  assert.equal(
    first.count,
    1,
    'the unmatched city is dropped, not fabricated a position',
  );
  assert.equal(first.cities[0].municipioId, '28079');
  assert.equal(first.cities[0].uvIndex, 8);
  assert.equal(first.cities[0].lat, 40.4168);
  assert.equal(first.cities[0].lon, -3.7038);
  assert.equal(first.elaborated, '2026-09-12T03:52:02');
  assert.equal(calls, 4, 'municipios envelope + datos, uvi envelope + datos');

  assert.equal(json(await request()).count, 1);
  assert.equal(
    calls,
    4,
    'within the 3h TTL: served from memory cache, no new upstream calls',
  );

  now += 3 * 3600_000 + 60_000; // past the 3-hour TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = json(await request());
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 1, 'stale cache beats an empty layer');
});

const BEACH_NOMENCLATOR_FIXTURE = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-6.9944, 36.9589] },
      properties: { NOMBRE: 'La Barrosa', ID: '1101503' },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-4.4078, 36.7192] },
      properties: { NOMBRE: 'La Malagueta', ID: '2906707' },
    },
  ],
};

function beachForecastFixture(nombre, localidad, waterTempC = 22) {
  return Buffer.from(
    JSON.stringify([
      {
        nombre,
        localidad,
        prediccion: {
          dia: [
            {
              estadoCielo: { descripcion1: 'despejado' },
              tAgua: { valor1: waterTempC },
              fecha: 20260913,
            },
          ],
        },
      },
    ]),
    'latin1',
  );
}

test('AEMET beaches proxy never blocks a request on its own sweep, and fills in as the paced background sweep completes, cached at 6h', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 13, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    if (url.hostname === 'www.aemet.es') {
      assert.equal(url.pathname, '/es/api-eltiempo/municipios/9/playas');
      return Response.json(BEACH_NOMENCLATOR_FIXTURE);
    }
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/playa-1101503-datos-fixture')) {
      return new Response(beachForecastFixture('La Barrosa', 11015), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/playa-2906707-datos-fixture')) {
      return new Response(beachForecastFixture('La Malagueta', 29067), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    if (url.pathname.endsWith('/prediccion/especifica/playa/1101503')) {
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/playa-1101503-datos-fixture',
      });
    }
    assert.ok(
      url.pathname.endsWith('/prediccion/especifica/playa/2906707'),
      `unexpected path ${url.pathname}`,
    );
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/playa-2906707-datos-fixture',
    });
  });
  // paceMs/throttleCooldownMs: 0 — this test drives the real sweep to
  // completion via `_sweepPromiseForTest()` rather than fighting fake timers
  // against a fire-and-forget background loop; production always uses the
  // real conservative pacing (see the factory's own defaults).
  const plugin = aemetBeachesProxy({ paceMs: 0, throttleCooldownMs: 0 });
  const request = install(plugin);
  assert.equal((await request()).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(
    calls,
    0,
    'keyless never even fetches the (keyless) nomenclator',
  );
  process.env.AEMET_API_KEY = 'fixture-key';

  const cold = json(await request());
  assert.equal(
    cold.count,
    0,
    'a cold start responds immediately — never blocks on the sweep it just kicked off',
  );
  assert.equal(cold.stale, true);

  await plugin._sweepPromiseForTest();
  const warm = json(await request());
  assert.equal(warm.count, 2);
  const byId = Object.fromEntries(warm.beaches.map((b) => [b.id, b]));
  assert.equal(byId['1101503'].name, 'La Barrosa');
  assert.equal(byId['1101503'].forecast.waterTempC, 22);
  assert.equal(byId['1101503'].forecast.municipioId, '11015');
  assert.equal(byId['2906707'].name, 'La Malagueta');
  assert.equal(
    calls,
    5,
    'one nomenclator fetch + 2 beaches × (envelope + datos)',
  );
  assert.equal(warm.stale, false);

  const callsAfterFirstSweep = calls;
  json(await request());
  assert.equal(
    calls,
    callsAfterFirstSweep,
    'within the 6h TTL: served from memory cache, no new sweep started',
  );

  const status = json(await request('/status'));
  assert.equal(status.hasKey, true);
  assert.equal(status.count, 2);
  assert.equal(status.stale, false);

  now += 6 * 3600_000 + 60_000; // past the 6-hour TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const staleResponse = json(await request());
  assert.equal(
    staleResponse.count,
    2,
    'a new sweep starting still serves the last-known readings immediately',
  );
  await plugin._sweepPromiseForTest();
  const afterFailedSweep = json(await request('/status'));
  assert.equal(
    afterFailedSweep.stale,
    true,
    'a wholesale-failed sweep must not report freshness it never earned',
  );
  assert.equal(
    afterFailedSweep.count,
    2,
    'the failed sweep did not drop any previously-cached beach',
  );
});

test("AEMET beaches proxy keeps a beach's last-known forecast when only that beach's refresh fails, instead of dropping it from the layer", async (t) => {
  isolate(t, { AEMET_API_KEY: 'fixture-key' });
  let now = Date.UTC(2026, 8, 13, 12);
  t.mock.method(Date, 'now', () => now);
  let brosaFails = false;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const url = new URL(raw);
    if (url.hostname === 'www.aemet.es')
      return Response.json(BEACH_NOMENCLATOR_FIXTURE);
    if (url.pathname.endsWith('/playa-1101503-datos-fixture')) {
      if (brosaFails) throw new Error('flaky upstream');
      return new Response(beachForecastFixture('La Barrosa', 11015, 21), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/playa-2906707-datos-fixture')) {
      return new Response(beachForecastFixture('La Malagueta', 29067, 24), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/prediccion/especifica/playa/1101503')) {
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/playa-1101503-datos-fixture',
      });
    }
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/playa-2906707-datos-fixture',
    });
  });
  const plugin = aemetBeachesProxy({ paceMs: 0, throttleCooldownMs: 0 });
  const request = install(plugin);

  json(await request());
  await plugin._sweepPromiseForTest();
  const first = json(await request());
  assert.equal(first.count, 2);
  assert.equal(
    Object.fromEntries(first.beaches.map((b) => [b.id, b]))['1101503'].forecast
      .waterTempC,
    21,
  );

  now += 6 * 3600_000 + 60_000; // past the 6-hour TTL
  brosaFails = true;
  json(await request()); // kicks off the next sweep
  await plugin._sweepPromiseForTest();
  const second = json(await request());
  assert.equal(
    second.count,
    2,
    'the flaky beach is kept from its last successful sweep, not dropped',
  );
  const byId = Object.fromEntries(second.beaches.map((b) => [b.id, b]));
  assert.equal(
    byId['1101503'].forecast.waterTempC,
    21,
    'still the OLD reading — this sweep never overwrote it',
  );
  assert.equal(
    byId['2906707'].forecast.waterTempC,
    24,
    'the healthy beach refreshed normally',
  );
});

test('AEMET beaches proxy cools down on an explicit 429 without corrupting cached data, and revisits that beach on the next sweep', async (t) => {
  isolate(t, { AEMET_API_KEY: 'fixture-key' });
  let now = Date.UTC(2026, 8, 13, 12);
  t.mock.method(Date, 'now', () => now);
  let brosaCallCount = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const url = new URL(raw);
    if (url.hostname === 'www.aemet.es')
      return Response.json(BEACH_NOMENCLATOR_FIXTURE);
    if (url.pathname.endsWith('/playa-1101503-datos-fixture')) {
      return new Response(beachForecastFixture('La Barrosa', 11015, 21), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/playa-2906707-datos-fixture')) {
      return new Response(beachForecastFixture('La Malagueta', 29067, 24), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/prediccion/especifica/playa/1101503')) {
      brosaCallCount++;
      if (brosaCallCount === 1) {
        return Response.json(
          {},
          { status: 429, headers: { 'remaining-request-endpoint': '0' } },
        );
      }
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/playa-1101503-datos-fixture',
      });
    }
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/playa-2906707-datos-fixture',
    });
  });
  const plugin = aemetBeachesProxy({ paceMs: 0, throttleCooldownMs: 1 });
  const request = install(plugin);

  json(await request());
  await plugin._sweepPromiseForTest();
  const first = json(await request());
  assert.equal(
    first.count,
    1,
    'the rate-limited beach is skipped this sweep, not fabricated',
  );
  assert.equal(first.beaches[0].id, '2906707');

  now += 6 * 3600_000 + 60_000; // past the 6-hour TTL — a fresh sweep retries the previously-limited beach
  json(await request());
  await plugin._sweepPromiseForTest();
  const second = json(await request());
  assert.equal(
    second.count,
    2,
    'the previously rate-limited beach succeeds on the next sweep',
  );
});

test('AEMET environmental proxy joins ozone/radiation rows to station coordinates by indicativo, decodes UTF-8 (not latin1), and caches memory-only at 3h', async (t) => {
  isolate(t, { AEMET_API_KEY: '' });
  let now = Date.UTC(2026, 8, 13, 12);
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const stationsRaw = [
    {
      idema: '1387',
      ubi: 'A CORUÑA',
      lat: '43.365969',
      lon: '-8.421517',
      fint: '2026-09-13T12:00:00',
    },
    {
      idema: '8178D',
      ubi: 'ALBACETE',
      lat: '38.9479',
      lon: '-1.8560',
      fint: '2026-09-13T12:00:00',
    },
    // No station for this ozone indicativo — must be dropped, not fabricated a position.
  ];
  const ozoneCsv =
    '"CAPA DE OZONO"\r\n"12-09-26"\r\n"Estación";"Indicativo";"OZONO"\r\n"A Coruña";"1387";"285"\r\n"Nowhere";"99999X";"999"\r\n';
  const radiationCsv =
    '"RADIACION SOLAR"\r\n"12-09-26"\r\n"Estación";"Indicativo";"Tipo";"5";"SUMA"\r\n"Albacete";"8178D";"GL";"1";"2333"\r\n';
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    const url = new URL(raw);
    assert.equal(url.hostname, 'opendata.aemet.es');
    if (url.pathname.endsWith('/stations-datos-fixture')) {
      return new Response(Buffer.from(JSON.stringify(stationsRaw), 'latin1'), {
        headers: { 'content-type': 'text/plain;charset=ISO-8859-15' },
      });
    }
    if (url.pathname.endsWith('/ozono-datos-fixture')) {
      return new Response(Buffer.from(ozoneCsv, 'utf8'), {
        headers: { 'content-type': 'text/plain;charset=UTF-8' },
      });
    }
    if (url.pathname.endsWith('/radiacion-datos-fixture')) {
      return new Response(Buffer.from(radiationCsv, 'utf8'), {
        headers: { 'content-type': 'text/plain;charset=UTF-8' },
      });
    }
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    if (url.pathname.includes('/observacion/convencional/todas')) {
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/stations-datos-fixture',
      });
    }
    if (url.pathname.includes('/red/especial/ozono')) {
      return Response.json({
        descripcion: 'exito',
        estado: 200,
        datos: 'https://opendata.aemet.es/ozono-datos-fixture',
      });
    }
    assert.ok(
      url.pathname.includes('/red/especial/radiacion'),
      `unexpected path ${url.pathname}`,
    );
    return Response.json({
      descripcion: 'exito',
      estado: 200,
      datos: 'https://opendata.aemet.es/radiacion-datos-fixture',
    });
  });
  const request = install(aemetEnvironmentalProxy());
  assert.equal((await request()).status, 503, 'keyless');
  assert.equal(json(await request('/status')).hasKey, false);
  assert.equal(calls, 0);
  process.env.AEMET_API_KEY = 'fixture-key';

  const first = json(await request());
  assert.equal(
    first.count,
    2,
    'the unmatched ozone row (99999X) is dropped, not fabricated a position',
  );
  const byIndicativo = Object.fromEntries(
    first.stations.map((s) => [s.indicativo, s]),
  );
  assert.equal(
    byIndicativo['1387'].name,
    'A Coruña',
    'the genuinely-UTF-8 name decodes correctly, not as latin1 mojibake',
  );
  assert.equal(byIndicativo['1387'].lat, 43.365969);
  assert.equal(byIndicativo['1387'].ozoneDobson, 285);
  assert.equal(
    byIndicativo['1387'].globalRadiationSum,
    null,
    'a station with only ozone data leaves radiation fields null',
  );
  assert.equal(byIndicativo['8178D'].globalRadiationSum, 2333);
  assert.equal(
    byIndicativo['8178D'].ozoneDobson,
    null,
    'a station with only radiation data leaves ozone null',
  );
  assert.equal(
    calls,
    6,
    'stations envelope+datos, ozone envelope+datos, radiation envelope+datos',
  );

  assert.equal(json(await request()).count, 2);
  assert.equal(
    calls,
    6,
    'within the 3h TTL: served from memory cache, no new upstream calls',
  );

  now += 3 * 3600_000 + 60_000; // past the 3-hour TTL
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream down');
  });
  const stale = json(await request());
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 2, 'stale cache beats an empty layer');
});

const FIRMS_NOW = Date.UTC(2026, 8, 12, 12);
// 40 detections an hour old and one that turns 24 h old five minutes after FIRMS_NOW.
const firmsCsv = (lat = 30) =>
  'latitude,longitude,acq_date,acq_time,confidence,frp\n' +
  '30,-97,2026-09-11,1205,h,10\n' +
  `${lat},-97,2026-09-12,1100,h,10\n`.repeat(40);
const LEAVES_AT = FIRMS_NOW + 5 * 60_000;

/** The payload serialised afresh for `now`: a kept body must equal it byte for byte. */
const afresh = (body, csv, now) => {
  const { fetchedAt, stale, ttlMs, sources } = JSON.parse(body);
  const fires = filterTrailing24h(parseFirmsCsv(csv), now);
  return JSON.stringify({
    fetchedAt,
    stale,
    ttlMs,
    sources,
    count: fires.length,
    fires,
  });
};

function firmsHarness(t) {
  isolate(t, { FIRMS_MAP_KEY: 'fixture-key' });
  const clock = { now: FIRMS_NOW, csv: firmsCsv() };
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(globalThis, 'fetch', async (raw) =>
    new URL(raw).pathname.includes('VIIRS_NOAA20') && clock.csv
      ? new Response(clock.csv)
      : new Response('offline', { status: 503 }),
  );
  const request = install(firmsProxy());
  return {
    clock,
    request: (encoding) =>
      request(
        '/',
        'GET',
        encoding === undefined ? {} : { 'accept-encoding': encoding },
      ),
  };
}

test('FIRMS reuses the kept body and gzips it once for clients that accept gzip', async (t) => {
  const { clock, request } = firmsHarness(t);
  const first = await request();
  clock.now = LEAVES_AT;
  const second = await request();
  assert.equal(first.status, 200);
  assert.ok(Buffer.isBuffer(first.body));
  assert.equal(second.body, first.body);
  assert.equal(first.body.toString(), afresh(first.body, clock.csv, FIRMS_NOW));
  assert.equal(json(first).count, 41);
  assert.deepEqual(first.headers, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  });
  const gzipped = await request('gzip, deflate, br');
  assert.deepEqual(gzipped.headers, {
    ...first.headers,
    'Content-Encoding': 'gzip',
  });
  const refused = await request('gzip;q=0, br');
  assert.deepEqual(refused.headers, first.headers);
  assert.equal(refused.body, first.body);
  assert.equal(gunzipSync(gzipped.body).toString(), first.body.toString());
  assert.ok(gzipped.body.byteLength < first.body.byteLength);
  assert.equal((await request('gzip')).body, gzipped.body);

  clock.now = LEAVES_AT + 1;
  const a = request('gzip');
  const b = request('gzip');
  let zipped = false;
  a.then(() => {
    zipped = true;
  });
  const plain = await request();
  assert.equal(zipped, false, 'an identity response does not wait for gzip');
  const [x, y] = await Promise.all([a, b]);
  assert.equal(
    x.body,
    y.body,
    'concurrent gzip requests share one compression',
  );
  assert.equal(gunzipSync(x.body).toString(), plain.body.toString());
});

test('FIRMS rebuilds the kept body when the request would get a different payload', async (t) => {
  const { clock, request } = firmsHarness(t);
  const before = await request();
  const { count, ttlMs } = json(before);
  assert.equal(count, 41);

  clock.now = LEAVES_AT + 1;
  const after = gunzipSync((await request('gzip')).body);
  assert.equal(JSON.parse(after).count, 40);
  assert.equal(after.toString(), afresh(after, clock.csv, clock.now));

  clock.now = LEAVES_AT;
  const rollback = await request();
  assert.equal(json(rollback).count, 41);
  assert.equal(
    rollback.body.toString(),
    afresh(rollback.body, clock.csv, clock.now),
  );

  clock.now = LEAVES_AT + 1;
  const previous = await request();
  assert.equal(json(previous).count, 40);
  clock.csv = firmsCsv(31);
  clock.now = FIRMS_NOW + ttlMs + 60_000;
  const refreshed = await request();
  const payload = json(refreshed);
  assert.equal(payload.fetchedAt, clock.now);
  assert.equal(payload.stale, false);
  assert.equal(payload.count, 40);
  assert.ok(payload.fires.every((fire) => fire.lat === 31));
  assert.notEqual(refreshed.body, previous.body);
  assert.equal(
    refreshed.body.toString(),
    afresh(refreshed.body, clock.csv, clock.now),
  );

  clock.csv = null;
  clock.now += ttlMs;
  const stale = await request();
  assert.equal(json(stale).stale, true);
  assert.equal((await request()).body, stale.body);
});

test('GBFS keeps host/path/method guards, response caps and distinct information/status cache headers', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls++;
    assert.equal(new URL(raw).hostname, 'gbfs.lyft.com');
    return Response.json({ data: { stations: [] } });
  });
  const request = install(gbfsProxy());
  const target = (p) => '/' + encodeURIComponent('https://gbfs.lyft.com/' + p);
  assert.equal(
    (await request(target('station_status.json'), 'POST')).status,
    405,
  );
  assert.equal(
    (
      await request(
        '/' + encodeURIComponent('https://example.com/station_status.json'),
      )
    ).status,
    403,
  );
  assert.equal((await request(target('gbfs.json'))).status, 400);
  assert.equal((await request('/%zz')).status, 400);
  assert.equal(calls, 0);
  assert.equal(
    (await request(target('station_information.json'))).headers[
      'Cache-Control'
    ],
    'public, max-age=300',
  );
  assert.equal(
    (await request(target('station_status.json'))).headers['Cache-Control'],
    'no-store',
  );
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response('x', {
        headers: { 'content-length': String(6 * 1024 * 1024) },
      }),
  );
  assert.equal((await request(target('station_status.json'))).status, 502);
});

test('terrain middleware retains successful chunks around a failure and retries only missing points', async (t) => {
  isolate(t);
  const requests = [];
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const points = new URL(raw).searchParams
      .get('points')
      .split(';')
      .map((p) => p.split(',').map(Number));
    requests.push(points);
    if (fail && points[0][0] === 0.64) return new Response('', { status: 400 });
    return Response.json({
      results: points.map(([lon]) => ({ ellipsoid: lon + 100 })),
    });
  });
  const request = install(terrainHeightsProxy());
  const points = Array.from({ length: 130 }, (_, i) => `${i / 100},1`);
  const urls = [0, 64, 128].map(
    (start) => '/?points=' + points.slice(start, start + 64).join(';'),
  );
  assert.deepEqual(
    await Promise.all(urls.map(async (url) => (await request(url)).status)),
    [200, 502, 200],
  );
  assert.deepEqual(
    requests.map((p) => p.length).sort((a, b) => a - b),
    [2, 64, 64],
  );
  fail = false;
  const recovered = await Promise.all(urls.map((url) => request(url)));
  assert.ok(recovered.every((response) => response.status === 200));
  assert.deepEqual(
    requests[3],
    Array.from({ length: 64 }, (_, i) => [(i + 64) / 100, 1]),
  );
  assert.deepEqual(
    recovered.flatMap((response) => json(response).results),
    Array.from({ length: 130 }, (_, i) => ({ ellipsoid: i / 100 + 100 })),
  );
  assert.equal(requests.length, 4);
});

test('after a 429 the terrain proxy leaves the upstream alone and logs once', async (t) => {
  isolate(t);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('', { status: 429 });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const request = install(terrainHeightsProxy());
  // The retries' backoff runs on mocked time.
  let settled = false;
  const first = request('/?points=1,2').then(() => {
    settled = true;
  });
  for (let step = 0; step < 60 && !settled; step += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
  }
  assert.ok(settled, 'the first request settles within its retry budget');
  await first;
  const afterFirst = calls;
  assert.ok(afterFirst >= 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HTTP 429; pausing upstream for 60 s/);
  // New points during the pause: no upstream call, no new log line.
  const paused = await request('/?points=3,4');
  assert.equal(calls, afterFirst);
  assert.equal(paused.status, 502);
  assert.equal(warnings.length, 1);
});

test('a far-off Retry-After pauses the terrain upstream for at most 10 minutes', async (t) => {
  isolate(t);
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let limited = true;
  t.mock.method(globalThis, 'fetch', async () =>
    limited
      ? new Response('', { status: 429, headers: { 'retry-after': '86400' } })
      : Response.json({ results: [{ ellipsoid: 100 }] }),
  );
  const request = install(terrainHeightsProxy());
  // The first request spends its retry budget on 429s, then the pause begins.
  let settled = false;
  const first = request('/?points=1,2').then((res) => {
    settled = true;
    return res;
  });
  // Bounded: the retry budget is 10 s, so 60 simulated seconds is plenty.
  for (let step = 0; step < 60 && !settled; step += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
  }
  assert.ok(settled, 'the first request settles within its retry budget');
  assert.equal((await first).status, 502);
  limited = false;
  const pausedAt = Date.now();
  t.mock.timers.setTime(pausedAt + 9 * 60_000);
  assert.equal((await request('/?points=3,4')).status, 502, 'still paused');
  t.mock.timers.setTime(pausedAt + 10 * 60_000 + 1);
  assert.equal((await request('/?points=3,4')).status, 200, 'pause over');
});

/** Drive mocked timers until `promise` settles; the retry budget is 10 s. */
async function settleOnMockedTime(t, promise) {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  for (let step = 0; step < 60 && !settled; step += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
  }
  assert.ok(settled, 'the request settles within its retry budget');
  return tracked;
}

test('during a terrain 429 pause fully cached points, even stale ones, are still served', async (t) => {
  isolate(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let calls = 0;
  let limited = false;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return limited
      ? new Response('', { status: 429, headers: { 'retry-after': '300' } })
      : Response.json({ results: [{ ellipsoid: 100 }] });
  });
  const request = install(terrainHeightsProxy());
  assert.equal((await request('/?points=5,6')).status, 200);
  // Past the 30-day TTL, so 5,6 is stale and would normally be refreshed.
  t.mock.timers.setTime(Date.now() + 31 * 24 * 3600_000);
  limited = true;
  const first = await settleOnMockedTime(t, request('/?points=1,2'));
  assert.equal(first.status, 502);
  assert.equal(calls, 2, 'a Retry-After past the budget is not retried');
  const stale = await request('/?points=5,6');
  assert.equal(stale.status, 200);
  assert.deepEqual(json(stale).results, [{ ellipsoid: 100 }]);
  assert.equal((await request('/?points=5,6;7,8')).status, 502);
  assert.equal(calls, 2, 'no upstream call during the pause');
});

test('a terrain upstream failure other than 429 does not pause later requests', async (t) => {
  isolate(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('', { status: 503 });
  });
  const request = install(terrainHeightsProxy());
  const first = await settleOnMockedTime(t, request('/?points=1,2'));
  assert.equal(first.status, 502);
  const afterFirst = calls;
  const second = await settleOnMockedTime(t, request('/?points=3,4'));
  assert.equal(second.status, 502);
  assert.ok(calls > afterFirst, 'new points still go upstream after a 503');
});

test('a shorter concurrent Retry-After never cuts a terrain 429 pause short', async (t) => {
  isolate(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    calls += 1;
    const points = new URL(raw).searchParams.get('points');
    if (points.startsWith('0.'))
      return Response.json({ results: [{ ellipsoid: 1 }] });
    const retryAfter = points.startsWith('1.') ? '300' : '30';
    return new Response('', {
      status: 429,
      headers: { 'retry-after': retryAfter },
    });
  });
  const request = install(terrainHeightsProxy());
  // Load the disk cache first so both requests below reach the upstream in
  // order: the 300 s answer lands first, the 30 s answer after it.
  assert.equal((await request('/?points=0,0')).status, 200);
  const [long, short] = await settleOnMockedTime(
    t,
    Promise.all([request('/?points=1,2'), request('/?points=3,4')]),
  );
  assert.equal(long.status, 502);
  assert.equal(short.status, 502);
  const afterBoth = calls;
  t.mock.timers.setTime(Date.now() + 120_000);
  assert.equal((await request('/?points=5,6')).status, 502);
  assert.equal(calls, afterBoth, 'still paused by the 300 s Retry-After');
});
