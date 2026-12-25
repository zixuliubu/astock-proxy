const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

async function read(t, name, pool, tc = pool.length, type) {
  const urls = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    urls.push(url);
    const request = new EventEmitter();
    queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', JSON.stringify(url.includes('push2ex.')
        ? { rc: 0, data: { tc, pool } } : { code: 500 }));
      response.emit('end');
    });
    return request;
  });
  let result;
  await require('../api/' + name)({ method: 'GET', query: { date: '20261225', type } }, {
    setHeader() {}, status() { return this; }, json(body) { result = body; },
  });
  assert.equal(urls.length, 2);
  return { result, urls };
}

test('ladder accepts c and lbc without changing raw units or inventing first boards', async t => {
  const { result } = await read(t, 'lianban-ladder', [
    { c: '002101', lbc: 4, p: 10660 }, { code: '000001', lb: 2 },
    { c: '000002' }, { c: '300001', lbc: 1, n: '*ST example' },
  ]);
  assert.equal(result.ladder.total, 2);
  assert.deepEqual(result.ladder.distribution, { 4: 1, 2: 1 });
  assert.equal(result.ladder.highest[0].code, '002101');
  assert.equal(result.ladder.highest[0].price, 10.66);
  assert.equal(result.status, 'PARTIAL');
});

test('broken pool maps c but never infers the missing break clock', async t => {
  const { result } = await read(t, 'broken-limit', [{ c: '000001', fbt: 93000, zbc: 2 }]);
  assert.equal(result.push2ex.data[0].code, '000001');
  assert.equal(result.push2ex.data[0].breakTime, null);
});

test('down pool sorts by fund and maps c, lbt', async t => {
  const { result, urls } = await read(t, 'limit-down', [{ c: '000001', lbt: 145200 }]);
  assert.equal(result.push2ex.data[0].code, '000001');
  assert.equal(result.push2ex.data[0].lastLimitDownTime, 145200);
  assert.equal(new URL(urls.find(url => url.includes('push2ex'))).searchParams.get('sort'), 'fund:asc');
});

for (const name of ['limit-down', 'broken-limit', 'lianban-ladder']) {
  test(name + ' rejects silent data loss', async t => {
    const { result } = await read(t, name, [], 66);
    assert.equal(result.success, false);
    assert.equal(result.status, 'DATA_INSUFFICIENT');
    if (name === 'lianban-ladder') assert.equal(result.ladder, null);
  });
}

test('sentiment with both branches unavailable is not a successful empty observation', async t => {
  const { result } = await read(t, 'sentiment', []);
  assert.equal(result.success, false);
  assert.equal(result.status, 'DATA_INSUFFICIENT');
});

test('same node reuses provider counts without fake breadth or zeroes', () => {
  const { supplementSentiment } = require('../api/_topic-pool');
  const data = {
    marketSentiment: { success: false, status: 'DATA_INSUFFICIENT' },
    limitUpPool: { success: true, push2ex: { count: 2, data: [
      { code: '002101', continuousBoards: 4 }, { code: '000001', continuousBoards: 1 },
    ] } },
    limitDownPool: { success: true, push2ex: { count: 0, data: [] } },
    brokenLimitPool: { success: true, push2ex: { count: 1, data: [{ name: 'unknown' }] } },
  };
  supplementSentiment(data);
  const result = data.marketSentiment;
  assert.equal(result.upstreamSuccess, false);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.sentiment.limitUp, 2);
  for (const key of ['rise', 'fall', 'limitDown', 'brokenCount', 'brokenRatio']) {
    assert.equal(result.sentiment[key], null);
  }
  assert.deepEqual(result.boardDistribution.distribution, { 4: 1, 1: 1 });
});

test('complete native sentiment is left untouched', () => {
  const { supplementSentiment } = require('../api/_topic-pool');
  const raw = { success: true, sentiment: { rise: 20 }, boardDistribution: { total: 2 } };
  const data = { marketSentiment: raw };
  supplementSentiment(data);
  assert.equal(data.marketSentiment, raw);
});

for (const type of ['down', 'broken']) {
  test('risk pool reuses corrected ' + type + ' adapter', async t => {
    const { result } = await read(t, 'risk-pools', [{ c: '000001' }], 1, type);
    assert.equal(result.push2ex.data[0].code, '000001');
    assert.equal(result.type, type);
  });
}

test('empty count must be explicit for pre-open sentiment', () => {
  const { supplementSentiment } = require('../api/_topic-pool');
  const data = { marketSentiment: { success: false },
    limitUpPool: { success: true, push2ex: { count: 0, data: [], confirmedEmpty: true } } };
  supplementSentiment(data);
  assert.equal(data.marketSentiment.sentiment.limitUp, 0);
  assert.equal(data.marketSentiment.sentiment.limitDown, null);
  assert.equal(data.marketSentiment.status, 'PARTIAL');
});

test('missing counts do not turn into artificial declines in timeline deltas', () => {
  const { buildChanges } = require('../api/intraday-timeline');
  const rows = buildChanges([{ brief: { limitUp: 4 } }, { brief: { limitUp: null } }]);
  assert.equal(rows[1].delta.limitUp, null);
});

test('old incomplete pages, duplicate codes and business errors fail closed', () => {
  const { topicPool } = require('../api/_topic-pool');
  assert.throws(() => topicPool({ rc: 1, data: { pool: [], tc: 0 } }, 200));
  assert.throws(() => topicPool({ data: { pool: [] } }, 200));
  assert.throws(() => topicPool({ data: { tc: 3, pool: [{ c: '000001' }] } }, 200));
  assert.throws(() => topicPool({ data: { tc: 2, pool: [{ c: '000001' }, { c: '000001' }] } }, 200));
});
