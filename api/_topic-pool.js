// A nonzero declared total with an empty page is not a confirmed empty pool.
function topicPool(reply, pageSize) {
  const { pool, tc } = reply?.data || {};
  if ((reply?.rc != null && reply.rc !== 0) || !Array.isArray(pool) ||
      (tc != null && (!Number.isSafeInteger(tc) || tc < 0 || pool.length !== Math.min(tc, pageSize))) ||
      (!pool.length && tc !== 0) || pool.length > pageSize) {
    throw new Error('TOPIC_POOL_UNVERIFIED');
  }
  const seen = new Set();
  return pool.map(row => {
    const code = String(row?.c ?? row?.code ?? row?.SECURITY_CODE ?? row?.symbol ?? '').trim();
    if (!/^[0-9]{6}$/.test(code) || (row.c && row.code && row.c !== row.code)) {
      throw new Error('TOPIC_POOL_CODE_INVALID');
    }
    if (seen.has(code)) throw new Error('TOPIC_POOL_DUPLICATE');
    seen.add(code);
    return { ...row, code };
  });
}

function coverage(xgb, push, pageSize) {
  if (!xgb && !push) return { success: false, status: 'DATA_INSUFFICIENT' };
  return { success: true, status: xgb && push && push.length < pageSize ? 'OK' : 'PARTIAL' };
}

// Keep the original provider result. Same-capture observations have narrower scope.
function supplementSentiment(data) {
  const raw = data.marketSentiment;
  if (raw?.success === true && raw.sentiment && raw.boardDistribution) return;
  function verified(component) {
    const part = component?.push2ex;
    if (component?.success !== true || !Array.isArray(part?.data) ||
        (!part.data.length && part.confirmedEmpty !== true) || part.count !== part.data.length || part.count >= 100 ||
        !part.data.every(row => typeof row?.code === 'string' && /^[0-9]{6}$/.test(row.code)) ||
        new Set(part.data.map(row => row.code)).size !== part.count) return null;
    return part.data;
  }
  const up = verified(data.limitUpPool);
  const down = verified(data.limitDownPool);
  const broken = verified(data.brokenLimitPool);
  if (!up && !down && !broken) return;
  const distribution = {};
  for (const row of up || []) {
    const height = row.continuousBoards;
    if (Number.isSafeInteger(height) && height > 0 && height <= 1000) {
      distribution[height] = (distribution[height] || 0) + 1;
    }
  }
  const observed = { limitUp: up?.length ?? null, limitDown: down?.length ?? null,
    brokenCount: broken?.length ?? null, brokenRatio: null, rise: null, fall: null };
  const useOriginal = raw?.success === true && raw.sentiment;
  data.marketSentiment = {
    success: true, status: 'PARTIAL', source: useOriginal ? 'xuangubao' : 'push2ex',
    upstreamSuccess: raw?.success === true, upstreamStatus: raw?.status ?? null, scopeComplete: false,
    sentiment: useOriginal || observed,
    boardDistribution: (raw?.success === true && raw.boardDistribution
      ? { ...raw.boardDistribution, source: 'xuangubao' } : null) ?? (up && Object.keys(distribution).length
      ? { total: up.length, distribution, source: 'push2ex' } : null),
    poolObservations: { ...observed, source: 'push2ex', scopeComplete: false },
    updateTime: raw?.updateTime ?? null,
  };
}

module.exports = { topicPool, coverage, supplementSentiment };
