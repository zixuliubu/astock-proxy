const https = require('https');
const { topicPool, coverage } = require('./_topic-pool');
const { reconcileTextRows } = require('./_stock-utils');

function fetchJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers, timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data.replace(/^jQuery\(/, '').replace(/\);?$/, ''))); }
        catch (e) { reject(e); }
      });
      res.on('error', reject);
    }).on('error', reject).on('timeout', function () {
      this.destroy(); reject(new Error('timeout'));
    });
  });
}

const H = { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://quote.eastmoney.com/' };
const XGB_H = { 'User-Agent': 'Mozilla/5.0', 'Origin': 'https://xuangubao.cn', 'Referer': 'https://xuangubao.cn/' };
const UT = '7eea3edcaed734bea9cbfc24409ed989';
const DPT = 'wz.ztzt';

function isoTime(sec) {
  return sec ? new Date(sec * 1000).toISOString() : null;
}

async function xgbBrokenLimit() {
  const data = await fetchJson('https://flash-api.xuangubao.cn/api/pool/detail?pool_name=limit_up_broken', XGB_H);
  if (data?.code !== 20000 || !Array.isArray(data.data)) return null;
  return (data.data || []).map(it => ({
    code: it.symbol,
    name: it.stock_chi_name,
    price: it.price || null,
    changePct: it.change_percent || null,
    continuousBoards: it.limit_up_days || 0,
    firstLimitUpTime: isoTime(it.first_limit_up),
    lastLimitUpTime: isoTime(it.last_limit_up),
    breakTime: isoTime(it.last_break_limit_up || it.break_limit_up_time),
    industry: it.surge_reason?.related_plates?.[0]?.plate_name || '',
    reason: it.surge_reason?.surge_reason_title || '',
    isNew: it.is_new_stock || false,
    isST: it.stock_chi_name?.includes('ST') || false,
  }));
}

async function push2exBrokenLimit(date) {
  const targetDate = date || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const data = await fetchJson(
    `https://push2ex.eastmoney.com/getTopicZBPool?ut=${UT}&dpt=${DPT}&Pageindex=0&pagesize=200&sort=fbt:asc&date=${targetDate}&_=${Date.now()}`,
    H
  );
  const pool = topicPool(data, 200);
  return pool.map(it => ({
    code: it.code,
    name: it.n,
    price: (it.p || 0) / 1000,
    changePct: it.zdp || 0,
    turnover: it.hs || 0,
    continuousBoards: it.lbc ?? it.lb ?? null,
    firstLimitUpTime: it.fbt || null,
    lastLimitUpTime: it.lbt || null,
    breakTime: it.breakTime || null,
    industry: it.hybk || '',
    reason: it.reason || '',
  }));
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { date } = req.query;
  try {
    const [xgb, push] = await Promise.all([
      xgbBrokenLimit().catch(() => null),
      push2exBrokenLimit(date).catch(() => null),
    ]);
    const reconciledXgb = xgb ? reconcileTextRows(xgb, push || []) : null;

    return res.status(200).json({
      ...coverage(xgb, push, 200),
      xuangubao: reconciledXgb ? { count: reconciledXgb.length, data: reconciledXgb.slice(0, 100) } : null,
      push2ex: push ? { count: push.length, confirmedEmpty: push.length === 0, data: push.slice(0, 100) } : null,
      updateTime: new Date().toISOString(),
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
};

module.exports.push2exBrokenLimit = push2exBrokenLimit;
