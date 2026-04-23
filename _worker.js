// Cloudflare Pages - Advanced Mode (單檔 Worker) + PIN 驗證
// 整合所有 API 端點、搭配 Direct Upload 使用

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/')) {
      try { return await handleApi(request, env, path); }
      catch (e) { return json({ error: 'server_error', message: e.message }, 500); }
    }

    return env.ASSETS.fetch(request);
  }
};

async function handleApi(request, env, path) {
  const db = env.DB;
  if (!db) return json({ error: 'db_not_bound' }, 500);

  const m = request.method;

  // 新：登入/註冊合併端點
  if (path === '/api/auth' && m === 'POST') return handleAuth(request, db);

  if (path === '/api/answer' && m === 'POST') return handleAnswer(request, db);
  if (path === '/api/wrong' && m === 'POST') return handleWrong(request, db);
  if (path === '/api/clear-wrong' && m === 'POST') return handleClearWrong(request, db);
  if (path === '/api/leaderboard' && m === 'GET') return handleLeaderboard(db);

  return json({ error: 'not_found', path, method: m }, 404);
}

/* ===== 登入 or 註冊（合併）===== */
async function handleAuth(request, db) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'invalid_body' }, 400);

  const name = (body.name || '').toString().trim();
  const pin = (body.pin || '').toString().trim();
  if (!name) return json({ error: 'invalid_name' }, 400);
  if (name.length > 20) return json({ error: 'name_too_long' }, 400);
  if (!/^\d{4}$/.test(pin)) return json({ error: 'invalid_pin' }, 400);

  const pinHash = await hashPin(pin);
  const existing = await db.prepare('SELECT * FROM users WHERE name = ?').bind(name).first();

  if (existing) {
    // 名字存在 → 驗證 PIN
    if (existing.pin_hash !== pinHash) {
      return json({ error: 'wrong_pin' }, 401);
    }
    // 登入成功 → 讀回完整資料
    return await buildUserResponse(existing, db);
  }

  // 不存在 → 註冊
  const today = new Date().toISOString().slice(0, 10);
  await db.prepare('INSERT INTO users (name, first_challenge, pin_hash) VALUES (?, ?, ?)')
    .bind(name, today, pinHash).run();

  return json({
    user: { name, firstChallenge: today, correctCount: 0, totalCount: 0, wrongLog: {} },
    isNew: true
  }, 201);
}

async function buildUserResponse(userRow, db) {
  const res = await db.prepare('SELECT * FROM wrong_log WHERE user_name = ?').bind(userRow.name).all();
  const wrongLog = {};
  for (const row of (res.results || [])) {
    wrongLog[row.verb_masu] = {
      masu: row.verb_masu, kana: row.kana, meaning: row.meaning,
      group: row.group_num, teform: row.teform,
      wrongGroup: row.wrong_group, wrongTeform: row.wrong_teform,
      lastWrong: row.last_wrong
    };
  }
  return json({
    user: {
      name: userRow.name,
      firstChallenge: userRow.first_challenge,
      correctCount: userRow.correct_count,
      totalCount: userRow.total_count,
      wrongLog
    }
  });
}

/* ===== 記錄答題 ===== */
async function handleAnswer(request, db) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'invalid_body' }, 400);
  const name = (body.name || '').toString().trim();
  if (!name) return json({ error: 'invalid_name' }, 400);
  const correct = !!body.correct;

  const sql = correct
    ? 'UPDATE users SET total_count = total_count + 1, correct_count = correct_count + 1 WHERE name = ?'
    : 'UPDATE users SET total_count = total_count + 1 WHERE name = ?';
  const r = await db.prepare(sql).bind(name).run();
  if (!r.success || (r.meta && r.meta.changes === 0)) {
    return json({ error: 'user_not_found' }, 404);
  }

  const u = await db.prepare('SELECT correct_count, total_count FROM users WHERE name = ?').bind(name).first();
  return json({ correctCount: u.correct_count, totalCount: u.total_count });
}

/* ===== 記錄錯題 ===== */
async function handleWrong(request, db) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'invalid_body' }, 400);
  const name = (body.name || '').toString().trim();
  const verb = body.verb || {};
  const step = body.step === 'group' ? 'group' : 'teform';
  if (!name || !verb.masu) return json({ error: 'invalid_params' }, 400);

  const now = formatNow();
  const exists = await db.prepare(
    'SELECT verb_masu FROM wrong_log WHERE user_name = ? AND verb_masu = ?'
  ).bind(name, verb.masu).first();

  if (exists) {
    const col = step === 'group' ? 'wrong_group' : 'wrong_teform';
    await db.prepare(
      `UPDATE wrong_log SET ${col} = ${col} + 1, last_wrong = ?, kana = ?, meaning = ?, group_num = ?, teform = ?
       WHERE user_name = ? AND verb_masu = ?`
    ).bind(now, verb.kana || '', verb.meaning || '', verb.group || 0, verb.teform || '', name, verb.masu).run();
  } else {
    const wg = step === 'group' ? 1 : 0;
    const wt = step === 'teform' ? 1 : 0;
    await db.prepare(
      `INSERT INTO wrong_log
       (user_name, verb_masu, kana, meaning, group_num, teform, wrong_group, wrong_teform, last_wrong)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(name, verb.masu, verb.kana || '', verb.meaning || '', verb.group || 0, verb.teform || '', wg, wt, now).run();
  }

  const entry = await db.prepare('SELECT * FROM wrong_log WHERE user_name = ? AND verb_masu = ?').bind(name, verb.masu).first();
  return json({
    entry: {
      masu: entry.verb_masu, kana: entry.kana, meaning: entry.meaning,
      group: entry.group_num, teform: entry.teform,
      wrongGroup: entry.wrong_group, wrongTeform: entry.wrong_teform,
      lastWrong: entry.last_wrong
    }
  });
}

/* ===== 清除錯題 ===== */
async function handleClearWrong(request, db) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'invalid_body' }, 400);
  const name = (body.name || '').toString().trim();
  if (!name) return json({ error: 'invalid_name' }, 400);
  await db.prepare('DELETE FROM wrong_log WHERE user_name = ?').bind(name).run();
  return json({ success: true });
}

/* ===== 排行榜 ===== */
async function handleLeaderboard(db) {
  const res = await db.prepare(
    'SELECT name, first_challenge, correct_count, total_count FROM users ' +
    'ORDER BY correct_count DESC, first_challenge ASC'
  ).all();
  const users = (res.results || []).map(u => ({
    name: u.name,
    firstChallenge: u.first_challenge,
    correctCount: u.correct_count,
    totalCount: u.total_count
  }));
  return json({ users });
}

/* ===== 工具：SHA-256 PIN 雜湊 ===== */
async function hashPin(pin) {
  const data = new TextEncoder().encode(String(pin));
  const hash = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(hash);
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function formatNow() {
  const d = new Date();
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0') +
         ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}
