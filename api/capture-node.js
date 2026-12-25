const { supplementSentiment } = require('./_topic-pool');
const ASTOCK_BASE_URL = process.env.ASTOCK_BASE_URL || 'https://astock-proxy.vercel.app';
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const CAPTURE_SECRET = process.env.CAPTURE_SECRET;
const NODE_TTL_SECONDS = Number(process.env.NODE_TTL_SECONDS || 60 * 60 * 24 * 30);
const MAX_CAPTURE_LAG_MINUTES = Number(process.env.MAX_CAPTURE_LAG_MINUTES || 9);
const {
  TRADING_NODES,
  normalizeNode,
  resolveCaptureWindow,
  failure,
} = require('./_data-contracts');

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function chinaParts() {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date()).reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
  return {
    date: `${parts.year}${parts.month}${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    isoLike: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

function checkAuth(req) {
  if (!CAPTURE_SECRET) return { ok: false, status: 500, error: 'CAPTURE_SECRET is not configured' };
  const token = req.headers['x-capture-token'] || req.query?.token;
  if (token !== CAPTURE_SECRET) return { ok: false, status: 401, error: 'Unauthorized capture request' };
  return { ok: true };
}

async function redisCommand(command) {
  const response = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new Error(data.error || `Redis HTTP ${response.status}`);
  return data.result;
}

async function fetchJson(path, query = {}) {
  const url = new URL(path, ASTOCK_BASE_URL);
  Object.entries(query).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      data = { raw: text };
    }
    if (!response.ok) return { success: false, status: response.status, error: `HTTP ${response.status}`, data };
    return data;
  } catch (error) {
    return {
      success: false,
      error: error.name === 'AbortError' ? 'timeout' : String(error.message || error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

function brief(snapshot) {
  const overview = snapshot.data?.marketOverview?.overview || {};
  const sentiment = snapshot.data?.marketSentiment?.sentiment || snapshot.data?.marketOverview?.sentiment || {};
  const ladder = snapshot.data?.lianbanLadder?.ladder || {};
  const sectors = snapshot.data?.hotSectors?.data || [];
  const watch = snapshot.data?.watchlist?.summary || {};
  return {
    node: snapshot.node,
    chinaTime: snapshot.chinaTime,
    marketLabel: overview.label || sentiment.label || '待确认',
    turnoverYi: overview.turnoverYi ?? null,
    limitUp: sentiment.limitUp ?? null,
    limitDown: sentiment.limitDown ?? null,
    brokenCount: sentiment.brokenCount ?? null,
    brokenRatio: sentiment.brokenRatio ?? null,
    maxBoard: ladder.maxBoard ?? null,
    boardDistribution: ladder.distribution || null,
    topSectors: Array.isArray(sectors) ? sectors.slice(0, 5) : [],
    topAmountWatch: watch.topAmount || [],
    strongestSupport: watch.strongestSupport || [],
  };
}

async function collectSnapshot(node, date, captureMeta = {}) {
  const names = [
    'marketOverview', 'marketSentiment', 'lianbanLadder', 'limitUpPool',
    'brokenLimitPool', 'limitDownPool', 'hotSectors', 'watchlist', 'newsCatalysts',
  ];
  const results = await Promise.all([
    fetchJson('/api/market-overview'),
    fetchJson('/api/sentiment'),
    fetchJson('/api/lianban-ladder', { date }),
    fetchJson('/api/limit-up', { date }),
    fetchJson('/api/broken-limit', { date }),
    fetchJson('/api/limit-down', { date }),
    fetchJson('/api/sector'),
    fetchJson('/api/watchlist', { group: 'default' }),
    fetchJson('/api/news-catalysts'),
  ]);
  const data = Object.fromEntries(names.map((name, index) => [name, results[index]]));
  supplementSentiment(data);
  const cp = chinaParts();
  const snapshot = {
    node,
    scheduledChinaTime: node,
    date,
    chinaTime: cp.isoLike,
    capturedAt: new Date().toISOString(),
    source: 'capture-node',
    scheduledTargetNode: captureMeta.scheduledTargetNode || node,
    captureLagMinutes: captureMeta.captureLagMinutes ?? null,
    nodeResolution: captureMeta.nodeResolution || 'unknown',
    // Keep storage validation separate from the per-source coverage fields.
    componentCoverage: Object.fromEntries(names.map(name => [
      name, data[name]?.status ?? (data[name]?.success === true ? 'OK' : 'DATA_INSUFFICIENT'),
    ])),
    componentStatus: Object.fromEntries(names.map(name => [
      name,
      data[name]?.success === true ? 'ok' : data[name]?.status || 'failed',
    ])),
    data,
  };
  snapshot.brief = brief(snapshot);
  return snapshot;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return json(res, 405, failure('METHOD_NOT_ALLOWED', 'Method not allowed'));

  const auth = checkAuth(req);
  if (!auth.ok) return json(res, auth.status, failure('UNAUTHORIZED', auth.error));
  if (!REDIS_URL || !REDIS_TOKEN) {
    return json(res, 500, failure('CONFIG_ERROR', 'Upstash Redis is not configured'));
  }

  const cp = chinaParts();
  const date = String(req.query.date || cp.date).replace(/-/g, '');
  if (date !== cp.date) {
    return json(res, 409, failure('DATA_INSUFFICIENT', 'Historical or future snapshots cannot be reconstructed from current market data', {
      requestedDate: date,
      chinaDate: cp.date,
      chinaTime: cp.isoLike,
    }));
  }

  const captureWindow = resolveCaptureWindow(
    cp.time.slice(0, 5),
    req.query.node,
    MAX_CAPTURE_LAG_MINUTES,
  );
  if (!captureWindow.success) {
    const httpStatus = captureWindow.status === 'INVALID_ARGUMENT' ? 400 : 409;
    return json(res, httpStatus, failure(captureWindow.status, captureWindow.reason, {
      requestedNode: req.query.node || null,
      scheduledNodes: TRADING_NODES,
      chinaTime: cp.isoLike,
      captureWindow,
    }));
  }
  const requestedNode = captureWindow.node;
  const scheduledNodeProvided = req.query.scheduledNode !== undefined
    && req.query.scheduledNode !== null
    && req.query.scheduledNode !== '';
  const scheduledTargetNode = scheduledNodeProvided
    ? normalizeNode(req.query.scheduledNode)
    : requestedNode;
  if (scheduledNodeProvided && !scheduledTargetNode) {
    return json(res, 400, failure('INVALID_ARGUMENT', 'scheduledNode is not a valid China-time trading node', {
      scheduledNode: req.query.scheduledNode,
      scheduledNodes: TRADING_NODES,
      chinaTime: cp.isoLike,
    }));
  }
  if (scheduledTargetNode !== requestedNode) {
    return json(res, 409, failure('DATA_INSUFFICIENT', 'Stale scheduler target does not match the actual eligible node', {
      scheduledTargetNode,
      actualEligibleNode: requestedNode,
      chinaTime: cp.isoLike,
      captureWindow,
    }));
  }
  const key = `astock:intraday:v2:${date}`;

  try {
    const previousRaw = await redisCommand(['HGET', key, requestedNode]);
    if (previousRaw) {
      let previousSnapshot = null;
      try {
        previousSnapshot = JSON.parse(previousRaw);
      } catch (error) {
        previousSnapshot = null;
      }
      if (previousSnapshot) {
        return json(res, 200, {
          success: true,
          status: 'DUPLICATE_IGNORED',
          mode: 'saved_intraday_node_snapshot',
          key,
          storageSchema: 'redis_hash_by_scheduled_node_v3_first_valid_write',
          date,
          node: requestedNode,
          timeZone: 'Asia/Shanghai',
          scheduledTargetNode,
          stored: false,
          duplicatePolicy: 'first valid snapshot wins; later duplicate captures are ignored',
          existingCapturedAt: previousSnapshot.capturedAt || null,
          existingChinaTime: previousSnapshot.chinaTime || null,
          updateTime: new Date().toISOString(),
        });
      }
    }

    const snapshot = await collectSnapshot(requestedNode, date, {
      scheduledTargetNode,
      captureLagMinutes: captureWindow.lagMinutes,
      nodeResolution: captureWindow.resolution,
    });
    const criticalFailures = ['marketOverview', 'marketSentiment', 'lianbanLadder', 'hotSectors']
      .filter(name => snapshot.componentStatus[name] !== 'ok');
    const success = criticalFailures.length === 0;
    if (!success) {
      return json(res, 503, {
        success: false,
        status: 'DATA_INSUFFICIENT',
        mode: 'intraday_node_not_stored',
        key,
        date,
        node: requestedNode,
        timeZone: 'Asia/Shanghai',
        actualChinaTime: snapshot.chinaTime,
        scheduledTargetNode,
        stored: false,
        criticalFailures,
        componentStatus: snapshot.componentStatus,
        updateTime: new Date().toISOString(),
      });
    }

    snapshot.replacementCount = 0;
    snapshot.replacedPreviousCapturedAt = null;
    const stored = Number(await redisCommand(['HSETNX', key, requestedNode, JSON.stringify(snapshot)])) === 1;
    await redisCommand(['EXPIRE', key, String(NODE_TTL_SECONDS)]);
    const savedCount = Number(await redisCommand(['HLEN', key])) || 0;
    return json(res, success ? 200 : 503, {
      success,
      status: success ? 'OK' : 'DATA_INSUFFICIENT',
      mode: 'saved_intraday_node_snapshot',
      key,
      storageSchema: 'redis_hash_by_scheduled_node_v3_first_valid_write',
      date,
      node: requestedNode,
      timeZone: 'Asia/Shanghai',
      actualChinaTime: snapshot.chinaTime,
      scheduledTargetNode,
      captureLagMinutes: captureWindow.lagMinutes,
      nodeResolution: captureWindow.resolution,
      stored,
      replacedNode: false,
      replacementCount: 0,
      replacedPreviousCapturedAt: null,
      duplicatePolicy: 'first valid snapshot wins; later duplicate captures are ignored',
      savedCount,
      criticalFailures,
      componentStatus: snapshot.componentStatus,
      brief: snapshot.brief,
      updateTime: new Date().toISOString(),
    });
  } catch (error) {
    return json(res, 500, failure('UPSTREAM_FAILED', error.message, { key, date, node: requestedNode }));
  }
};

module.exports.collectSnapshot = collectSnapshot;
