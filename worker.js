/**
 * 考古題網站的後端：手機電腦同步＋AI 聊天（Cloudflare Worker）
 *
 * 在 Cloudflare 後台設定，不要寫在這個檔案裡：
 *   Secret  OPENAI_API_KEY   OpenAI 的 API 金鑰。只用同步、不用 AI 聊天的話可以不設
 *   Secret  ACCESS_CODE      自訂通行碼，至少 16 個字元
 *   Text    ALLOWED_ORIGIN   網站來源，例如 https://你的帳號.github.io（結尾不要有 / 或路徑）
 *   Text    MODEL            選填，預設 gpt-6.2-sol
 *   D1      DB               存同步紀錄和計次的 D1 資料庫（資料表會自動建立）
 */
const LIMIT = {
  perMinute: 5,          // 每分鐘最多幾題
  perDay: 40,            // 每天最多幾題（台灣時間換日，所有人合計）
  badCodes: 10,          // 同一個網路每 15 分鐘最多輸錯幾次通行碼
  question: 2000,        // 一則問題最多幾個字
  history: 8000,         // 附帶的前文總字數，超過就從最舊的開始捨棄
  turns: 12,             // 附帶的前文最多幾則
  body: 100_000,         // 請求大小上限（位元組）
  outputTokens: 4000,    // 回答長度上限，包含模型思考用掉的部分
  timeoutMs: 90_000,
  syncPerMinute: 120,    // 每分鐘最多同步幾次，所有裝置合計
  syncBody: 900_000,     // 同步請求大小上限（位元組）
  syncDoc: 24_000,       // 單日紀錄的長度上限
};

const INSTRUCTIONS = `你是資工所考試的家教，協助使用者準備數學、軟體（資料結構、演算法、作業系統）和硬體（計算機組織）的考古題。
用台灣繁體中文回答。先給答案或關鍵觀念，再用簡短步驟說明。
題目不完整或你沒看過某年某校的考題時，直接說不知道並請使用者貼上題目，不要編造題目或官方答案。不確定時要說明。
使用純文字，數學式用 Unicode 符號（例如 x²、√、Σ、≤、O(n log n)），不要用 LaTeX 或表格。程式碼用三個反引號包起來。`;

class Refuse extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const allowed = String(env.ALLOWED_ORIGIN || '').trim();
    const originOk = allowed !== '' && allowed !== '*' && origin === allowed;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Origin',
    };
    if (originOk) headers['Access-Control-Allow-Origin'] = origin;
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers });

    try {
      if (!originOk) throw new Refuse(403, 'origin', '這個網站沒有使用權限');
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: {
          ...headers,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
        } });
      }
      const path = new URL(request.url).pathname;
      if (request.method !== 'POST' || (!['/check', '/chat', '/sync'].includes(path))) {
        throw new Refuse(404, 'not_found', '找不到這個功能');
      }
      // 設定不完整就全部拒絕，不會在沒有保護的狀態下運作
      if (!env.DB || String(env.ACCESS_CODE || '').length < 16) {
        throw new Refuse(503, 'not_configured', '後端設定還沒完成');
      }

      await prepare(env.DB);
      await authorize(request, env);
      if (path === '/sync') {
        if (await bump(env.DB, 'sync:' + Math.floor(Date.now() / 60_000), 120) > LIMIT.syncPerMinute) {
          throw new Refuse(429, 'rate_sync', '同步太頻繁，稍後會自動再試');
        }
        return json(200, await syncDays(env.DB, await readBody(request, LIMIT.syncBody)));
      }
      if (!env.OPENAI_API_KEY) throw new Refuse(503, 'no_ai', '後端還沒設定 OpenAI 金鑰，AI 聊天不能用');
      if (path === '/check') return json(200, { ok: true });

      const input = parseMessages(await readBody(request));
      const now = Date.now();
      if (await bump(env.DB, 'min:' + Math.floor(now / 60_000), 120) > LIMIT.perMinute) {
        throw new Refuse(429, 'rate_minute', '問得太快了，請等一分鐘再試');
      }
      const day = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
      if (await bump(env.DB, 'day:' + day, 2 * 86400) > LIMIT.perDay) {
        throw new Refuse(429, 'rate_day', '今天的提問次數用完了，明天再試');
      }
      return json(200, await askOpenAI(env, input));
    } catch (e) {
      if (e instanceof Refuse) return json(e.status, { error: { code: e.code, message: e.message } });
      console.error('unexpected', e?.name, e?.message);   // 不記錄問題內容、通行碼或金鑰
      return json(500, { error: { code: 'server', message: '後端發生錯誤，請稍後再試' } });
    }
  },
};

/* ---------- 計次（D1） ---------- */
let ready;
function prepare(db) {
  ready ??= (async () => {
    await db.prepare('CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)').run();
    await db.prepare('CREATE TABLE IF NOT EXISTS days (k TEXT PRIMARY KEY, doc TEXT NOT NULL, v INTEGER NOT NULL)').run();
  })().catch(e => { ready = undefined; throw e; });
  return ready;
}
async function bump(db, k, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  if (Math.random() < 0.05) await db.prepare('DELETE FROM hits WHERE exp < ?').bind(now).run();
  const row = await db.prepare('INSERT INTO hits (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n')
    .bind(k, now + ttlSeconds).first();
  return row.n;
}

/* ---------- 同步 ---------- */
// 每天一列，v 是版本號。只有版本號相符才寫入，所以慢一步的裝置不會蓋掉別台剛改的內容
async function syncDays(db, body) {
  const put = body?.put;
  const ok = Array.isArray(put) && put.length <= 8 && put.every(p =>
    p && typeof p.k === 'string' && p.k >= '2026-12-25' && p.k <= '2027-01-25' && /^\d{4}-\d\d-\d\d$/.test(p.k) &&
    p.doc && typeof p.doc === 'object' && !Array.isArray(p.doc) && Number.isInteger(p.v) && p.v >= 0);
  if (!ok) throw new Refuse(400, 'bad_input', '同步資料格式不正確');
  const saved = [];
  for (const { k, doc, v } of put) {
    const text = JSON.stringify(doc);
    if (text.length > LIMIT.syncDoc) throw new Refuse(413, 'too_large', k + ' 的內容太長，請縮短備忘錄');
    const row = v === 0
      ? await db.prepare('INSERT INTO days (k, doc, v) VALUES (?, ?, 1) ON CONFLICT(k) DO NOTHING RETURNING v').bind(k, text).first()
      : await db.prepare('UPDATE days SET doc = ?, v = v + 1 WHERE k = ? AND v = ? RETURNING v').bind(text, k, v).first();
    if (row) saved.push(k);
  }
  const { results } = await db.prepare('SELECT k, doc, v FROM days').all();
  return { saved, days: results.map(d => ({ k: d.k, doc: JSON.parse(d.doc), v: d.v })) };
}

/* ---------- 通行碼 ---------- */
const sha = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
async function authorize(request, env) {
  let ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (ip.includes(':')) ip = ip.split(':').slice(0, 4).join(':');   // IPv6 以網段計
  const tag = Array.from((await sha(env.ACCESS_CODE + ip)).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
  const key = 'bad:' + tag + ':' + Math.floor(Date.now() / 900_000);   // 只存雜湊，不存 IP
  const row = await env.DB.prepare('SELECT n FROM hits WHERE k = ?').bind(key).first();
  if (row && row.n >= LIMIT.badCodes) throw new Refuse(429, 'locked', '通行碼輸錯太多次，請 15 分鐘後再試');

  const given = (request.headers.get('Authorization') || '').replace(/^Bearer /, '').slice(0, 400);
  let code = '';
  try { code = decodeURIComponent(given); } catch { /* 視為錯誤的通行碼 */ }
  const [a, b] = await Promise.all([sha(code), sha(env.ACCESS_CODE)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff !== 0) {
    await bump(env.DB, key, 1800);
    throw new Refuse(401, 'bad_code', '通行碼不正確');
  }
}

/* ---------- 輸入檢查 ---------- */
async function readBody(request, max = LIMIT.body) {
  const tooBig = () => new Refuse(413, 'too_large', '送出的內容太長');
  if (Number(request.headers.get('Content-Length')) > max) throw tooBig();
  if (!request.body) throw new Refuse(400, 'bad_input', '沒有收到問題');
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel(); throw tooBig(); }
    text += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(text + decoder.decode()); } catch { throw new Refuse(400, 'bad_input', '資料格式不正確'); }
}
function parseMessages(body) {
  const list = body?.messages;
  const valid = Array.isArray(list) && list.length > 0 && list.length <= 60 && list.every(m =>
    m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim() !== '');
  if (!valid || list.at(-1).role !== 'user') throw new Refuse(400, 'bad_input', '資料格式不正確');
  const question = list.at(-1).content.trim();
  if (question.length > LIMIT.question) throw new Refuse(413, 'too_large', `問題最多 ${LIMIT.question} 個字`);

  const past = [];
  let total = 0;
  for (const m of list.slice(0, -1).slice(-LIMIT.turns).reverse()) {
    total += m.content.length;
    if (total > LIMIT.history) break;
    past.unshift({ role: m.role, content: m.content });
  }
  while (past[0]?.role === 'assistant') past.shift();
  return [...past, { role: 'user', content: question }];
}

/* ---------- 呼叫 OpenAI ---------- */
async function askOpenAI(env, input) {
  let res, data;
  try {
    res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.MODEL || 'gpt-6.2-sol',
        reasoning: { effort: 'low' },
        instructions: INSTRUCTIONS,
        input,
        max_output_tokens: LIMIT.outputTokens,
        store: false,
      }),
      signal: AbortSignal.timeout(LIMIT.timeoutMs),
    });
    data = await res.json();
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new Refuse(504, 'timeout', 'AI 回答太久，請把問題縮小再試');
    throw new Refuse(502, 'upstream', '目前連不到 OpenAI，請稍後再試');
  }
  if (!res.ok) {
    const code = String(data?.error?.code || '');
    console.error('openai', res.status, code);
    if (res.status === 401 || res.status === 403) throw new Refuse(502, 'openai_key', 'OpenAI 金鑰無效或權限不足，請檢查後端設定');
    if (/spend_limit|usage_limit|insufficient_quota/.test(code)) throw new Refuse(502, 'openai_quota', 'OpenAI 額度用完或達到花費上限');
    if (res.status === 429) throw new Refuse(503, 'openai_busy', 'OpenAI 目前忙碌，請稍後再試');
    if (res.status === 400 || res.status === 404) throw new Refuse(502, 'openai_request', 'OpenAI 不接受這個請求，請檢查 MODEL 設定');
    throw new Refuse(502, 'upstream', 'OpenAI 發生錯誤，請稍後再試');
  }
  const parts = (data.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []);
  const reply = parts.map(c => c.type === 'output_text' ? c.text : c.type === 'refusal' ? c.refusal : '').join('').trim();
  const truncated = data.status === 'incomplete';
  if (!reply) throw new Refuse(502, 'empty', truncated ? '這題超過回答長度上限，請拆成小題再問' : 'AI 沒有產生回答，請再試一次');
  return { reply, truncated };
}
