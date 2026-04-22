const express    = require("express");
const cors       = require("cors");
const path       = require("path");
const { Pool }   = require("pg");

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// ── PostgreSQL ───────────────────────────────────────────────────────────────
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;

async function query(sql, params = []) {
  if (!pool) throw new Error("DATABASE_URL не задан");
  return pool.query(sql, params);
}

async function initDb() {
  if (!pool) { console.warn("DATABASE_URL не задан — работаем без БД"); return; }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_balances (
      telegram_user_id     TEXT PRIMARY KEY,
      username             TEXT DEFAULT '',
      balance              INTEGER NOT NULL DEFAULT 0,
      subscribers          INTEGER NOT NULL DEFAULT 100,
      rating               INTEGER NOT NULL DEFAULT 1000,
      games_played         INTEGER NOT NULL DEFAULT 0,
      max_multiplier_x100  INTEGER NOT NULL DEFAULT 100,
      total_earnings       INTEGER NOT NULL DEFAULT 0,
      total_wagered        INTEGER NOT NULL DEFAULT 0,
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Add missing columns if upgrading from old schema
  for (const col of ["username TEXT DEFAULT ''", "total_wagered INTEGER NOT NULL DEFAULT 0"]) {
    const [colName] = col.split(" ");
    await pool.query(`ALTER TABLE user_balances ADD COLUMN IF NOT EXISTS ${colName} ${col.slice(colName.length + 1)}`).catch(() => {});
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS referrals (
      id           SERIAL PRIMARY KEY,
      referrer_id  TEXT NOT NULL,
      referred_id  TEXT NOT NULL,
      total_bonus_earned INTEGER NOT NULL DEFAULT 0,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchases (
      id                   SERIAL PRIMARY KEY,
      telegram_user_id     TEXT NOT NULL,
      pack_id              TEXT NOT NULL,
      game_stars           INTEGER NOT NULL,
      tg_stars             INTEGER NOT NULL,
      telegram_payload     TEXT NOT NULL,
      status               TEXT NOT NULL DEFAULT 'pending',
      claimed              INTEGER NOT NULL DEFAULT 0,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id           SERIAL PRIMARY KEY,
      user_id      TEXT NOT NULL,
      username     TEXT DEFAULT '',
      amount       INTEGER NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending',
      admin_note   TEXT DEFAULT '',
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      processed_at TIMESTAMPTZ
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_history (
      id               SERIAL PRIMARY KEY,
      user_id          TEXT NOT NULL,
      game_type        TEXT NOT NULL,
      bet              INTEGER NOT NULL,
      result           TEXT NOT NULL,
      multiplier_x100  INTEGER NOT NULL DEFAULT 100,
      payout           INTEGER NOT NULL DEFAULT 0,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  console.log("База данных готова");
}

// ── Online counter ────────────────────────────────────────────────────────────
const sessions = new Map();
setInterval(() => {
  const cut = Date.now() - 3 * 60 * 1000;
  for (const [k, v] of sessions) { if (v < cut) sessions.delete(k); }
}, 60_000);
const online = () => { const cut = Date.now() - 2 * 60 * 1000; let n = 0; for (const v of sessions.values()) if (v > cut) n++; return Math.max(1, n); };

// ── Config ─────────────────────────────────────────────────────────────────
const BOT_TOKEN  = process.env.TELEGRAM_BOT_TOKEN;
const TG_API     = `https://api.telegram.org/bot${BOT_TOKEN}`;
const ADMIN_ID   = "8147164463";
const MIN_WITHDRAW = 500;

async function tg(method, body) {
  if (!BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN не задан");
  const r = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get("/api/healthz", (_req, res) => res.json({ status: "ok" }));

// ── Online ────────────────────────────────────────────────────────────────────
app.post("/api/online/ping", (req, res) => {
  const { sessionId } = req.body || {};
  if (sessionId) sessions.set(String(sessionId).slice(0, 64), Date.now());
  res.json({ online: online() });
});
app.get("/api/online/count", (_req, res) => res.json({ online: online() }));

// ── Balance ────────────────────────────────────────────────────────────────────
app.get("/api/balance/:userId", async (req, res) => {
  if (!pool) return res.json({ balance: 0, subscribers: 100, rating: 1000, gamesPlayed: 0, maxMultiplier: 1, totalEarnings: 0, totalWagered: 0, username: "", isNew: true });
  try {
    const { rows } = await query("SELECT * FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [req.params.userId]);
    if (!rows.length) return res.json({ balance: 0, subscribers: 100, rating: 1000, gamesPlayed: 0, maxMultiplier: 1, totalEarnings: 0, totalWagered: 0, username: "", isNew: true });
    const r = rows[0];
    res.json({ balance: r.balance, subscribers: r.subscribers, rating: r.rating, gamesPlayed: r.games_played, maxMultiplier: r.max_multiplier_x100 / 100, totalEarnings: r.total_earnings, totalWagered: r.total_wagered || 0, username: r.username || "", isNew: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/balance/save", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "DATABASE_URL не задан" });
  const { telegramUserId, balance, subscribers, rating, gamesPlayed, maxMultiplier, totalEarnings, totalWagered, username } = req.body;
  if (!telegramUserId) return res.status(400).json({ error: "Нет telegramUserId" });
  try {
    await query(
      `INSERT INTO user_balances (telegram_user_id,username,balance,subscribers,rating,games_played,max_multiplier_x100,total_earnings,total_wagered,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (telegram_user_id) DO UPDATE SET
         username=EXCLUDED.username, balance=EXCLUDED.balance, subscribers=EXCLUDED.subscribers,
         rating=EXCLUDED.rating, games_played=EXCLUDED.games_played, max_multiplier_x100=EXCLUDED.max_multiplier_x100,
         total_earnings=EXCLUDED.total_earnings, total_wagered=EXCLUDED.total_wagered, updated_at=NOW()`,
      [telegramUserId, username||"", Math.max(0,Math.floor(balance||0)), Math.max(0,Math.floor(subscribers||100)),
       Math.max(0,Math.floor(rating||1000)), Math.max(0,Math.floor(gamesPlayed||0)),
       Math.max(100,Math.floor((maxMultiplier||1)*100)), Math.max(0,Math.floor(totalEarnings||0)),
       Math.max(0,Math.floor(totalWagered||0))]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Game History ───────────────────────────────────────────────────────────────
app.post("/api/game-history/log", async (req, res) => {
  if (!pool) return res.json({ ok: true });
  const { userId, gameType, bet, result, multiplier, payout } = req.body;
  try {
    await query("INSERT INTO game_history (user_id,game_type,bet,result,multiplier_x100,payout) VALUES ($1,$2,$3,$4,$5,$6)",
      [userId, gameType, Math.max(0,Math.floor(bet||0)), result, Math.round((multiplier||1)*100), Math.max(0,Math.floor(payout||0))]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/game-history/:userId", async (req, res) => {
  if (!pool) return res.json({ history: [] });
  try {
    const { rows } = await query("SELECT * FROM game_history WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50", [req.params.userId]);
    res.json({ history: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Referral ──────────────────────────────────────────────────────────────────
app.post("/api/referral/register", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Нет БД" });
  const { referrerId, newUserId } = req.body || {};
  if (!referrerId || !newUserId || referrerId === newUserId) return res.status(400).json({ error: "Неверные данные" });
  try {
    const { rows: exists } = await query("SELECT id FROM referrals WHERE referrer_id=$1 AND referred_id=$2 LIMIT 1", [referrerId, newUserId]);
    if (!exists.length) {
      await query("INSERT INTO referrals (referrer_id,referred_id) VALUES ($1,$2)", [referrerId, newUserId]);
      await query("INSERT INTO user_balances (telegram_user_id,balance) VALUES ($1,50) ON CONFLICT (telegram_user_id) DO UPDATE SET balance=user_balances.balance+50,updated_at=NOW()", [referrerId]);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/referral/list/:userId", async (req, res) => {
  if (!pool) return res.json({ referrals: [] });
  try {
    const { rows } = await query("SELECT referred_id, created_at FROM referrals WHERE referrer_id=$1 ORDER BY created_at DESC", [req.params.userId]);
    res.json({ referrals: rows.map(r => ({ userId: r.referred_id, date: r.created_at })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Withdrawal ────────────────────────────────────────────────────────────────
app.post("/api/withdraw/request", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Нет БД" });
  const { userId, amount } = req.body || {};
  const stars = Math.floor(Number(amount));
  if (!userId) return res.status(400).json({ error: "Нет userId" });
  if (!stars || stars < MIN_WITHDRAW) return res.status(400).json({ error: `Минимальный вывод: ${MIN_WITHDRAW} ⭐` });
  try {
    const { rows } = await query("SELECT * FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [userId]);
    if (!rows.length || rows[0].balance < stars) return res.status(400).json({ error: "Недостаточно звёзд" });
    const { rows: pend } = await query("SELECT id FROM withdrawals WHERE user_id=$1 AND status='pending' LIMIT 1", [userId]);
    if (pend.length) return res.status(400).json({ error: "У вас уже есть активная заявка" });
    await query("UPDATE user_balances SET balance=balance-$1,updated_at=NOW() WHERE telegram_user_id=$2", [stars, userId]);
    await query("INSERT INTO withdrawals (user_id,username,amount) VALUES ($1,$2,$3)", [userId, rows[0].username||"", stars]);
    res.json({ ok: true, message: "Заявка создана. Ожидайте обработки." });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/withdraw/history/:userId", async (req, res) => {
  if (!pool) return res.json({ history: [] });
  try {
    const { rows } = await query("SELECT * FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20", [req.params.userId]);
    res.json({ history: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Admin ─────────────────────────────────────────────────────────────────────
function adminOnly(req, res, next) {
  if (req.headers["x-admin-id"] !== ADMIN_ID) return res.status(403).json({ error: "Доступ запрещён" });
  next();
}

app.get("/api/admin/stats", adminOnly, async (_req, res) => {
  if (!pool) return res.json({ totalUsers: 0, totalStarsPurchased: 0, pendingWithdrawCount: 0, pendingWithdrawTotal: 0, totalBalancesInGame: 0 });
  try {
    const [u] = (await query("SELECT count(*) AS c FROM user_balances")).rows;
    const [p] = (await query("SELECT coalesce(sum(tg_stars),0) AS t FROM purchases WHERE status='completed'")).rows;
    const [w] = (await query("SELECT count(*) AS c, coalesce(sum(amount),0) AS t FROM withdrawals WHERE status='pending'")).rows;
    const [b] = (await query("SELECT coalesce(sum(balance),0) AS t FROM user_balances")).rows;
    res.json({ totalUsers: Number(u.c), totalStarsPurchased: Number(p.t), pendingWithdrawCount: Number(w.c), pendingWithdrawTotal: Number(w.t), totalBalancesInGame: Number(b.t) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/users", adminOnly, async (req, res) => {
  if (!pool) return res.json({ users: [] });
  const limit = Math.min(Number(req.query.limit)||30, 100);
  const offset = Number(req.query.page||0) * limit;
  try {
    const { rows } = await query("SELECT * FROM user_balances ORDER BY balance DESC LIMIT $1 OFFSET $2", [limit, offset]);
    res.json({ users: rows.map(r => ({ telegramUserId: r.telegram_user_id, username: r.username||"", balance: r.balance, gamesPlayed: r.games_played, totalEarnings: r.total_earnings, rating: r.rating, updatedAt: r.updated_at })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/give-stars", adminOnly, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Нет БД" });
  const { targetUserId, targetUsername, amount, note } = req.body || {};
  const stars = Math.floor(Number(amount));
  if (!stars || stars < 1) return res.status(400).json({ error: "Неверная сумма" });
  try {
    let userId = targetUserId;
    if (!userId && targetUsername) {
      const uname = targetUsername.replace(/^@/, "").toLowerCase();
      const { rows } = await query("SELECT telegram_user_id FROM user_balances WHERE lower(username)=$1 LIMIT 1", [uname]);
      if (!rows.length) return res.status(404).json({ error: `Пользователь @${uname} не найден` });
      userId = rows[0].telegram_user_id;
    }
    if (!userId) return res.status(400).json({ error: "Укажите targetUserId или targetUsername" });
    await query("INSERT INTO user_balances (telegram_user_id,balance) VALUES ($1,$2) ON CONFLICT (telegram_user_id) DO UPDATE SET balance=user_balances.balance+$2,updated_at=NOW()", [userId, stars]);
    if (BOT_TOKEN) await tg("sendMessage", { chat_id: userId, text: `⭐ Администратор пополнил ваш баланс на *${stars} звёзд*!${note ? `\n_${note}_` : ""}`, parse_mode: "Markdown" }).catch(() => {});
    res.json({ ok: true, userId, stars });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/withdrawals", adminOnly, async (req, res) => {
  if (!pool) return res.json({ withdrawals: [] });
  const status = req.query.status || "pending";
  try {
    const { rows } = status === "all"
      ? await query("SELECT * FROM withdrawals ORDER BY created_at DESC LIMIT 100")
      : await query("SELECT * FROM withdrawals WHERE status=$1 ORDER BY created_at DESC LIMIT 100", [status]);
    res.json({ withdrawals: rows.map(r => ({ id: r.id, userId: r.user_id, username: r.username||"", amount: r.amount, status: r.status, adminNote: r.admin_note||"", createdAt: r.created_at, processedAt: r.processed_at })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/process-withdrawal", adminOnly, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Нет БД" });
  const { id, action, note } = req.body || {};
  try {
    const { rows } = await query("SELECT * FROM withdrawals WHERE id=$1 AND status='pending' LIMIT 1", [id]);
    if (!rows.length) return res.status(404).json({ error: "Заявка не найдена" });
    const w = rows[0];
    if (action === "approve") {
      await query("UPDATE withdrawals SET status='approved',admin_note=$1,processed_at=NOW() WHERE id=$2", [note||"", id]);
      if (BOT_TOKEN) await tg("sendMessage", { chat_id: w.user_id, text: `✅ Ваш вывод на *${w.amount} ⭐* одобрен!\n\nЗвёзды будут переведены в течение 24 часов.`, parse_mode: "Markdown" }).catch(() => {});
    } else {
      const { rows: ur } = await query("SELECT balance FROM user_balances WHERE telegram_user_id=$1", [w.user_id]);
      if (ur.length) await query("UPDATE user_balances SET balance=balance+$1,updated_at=NOW() WHERE telegram_user_id=$2", [w.amount, w.user_id]);
      await query("UPDATE withdrawals SET status='rejected',admin_note=$1,processed_at=NOW() WHERE id=$2", [note||"", id]);
      if (BOT_TOKEN) await tg("sendMessage", { chat_id: w.user_id, text: `❌ Вывод на *${w.amount} ⭐* отклонён.${note ? `\nПричина: _${note}_\n` : ""}Звёзды возвращены.`, parse_mode: "Markdown" }).catch(() => {});
    }
    res.json({ ok: true, action });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/set-balance", adminOnly, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Нет БД" });
  const { userId, balance } = req.body || {};
  try {
    await query("UPDATE user_balances SET balance=$1,updated_at=NOW() WHERE telegram_user_id=$2", [Math.max(0,Math.floor(Number(balance))), userId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/user/:userId", adminOnly, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Нет БД" });
  try {
    const { rows } = await query("SELECT * FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [req.params.userId]);
    if (!rows.length) return res.status(404).json({ error: "Не найден" });
    const { rows: w } = await query("SELECT * FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10", [req.params.userId]);
    res.json({ user: rows[0], withdrawals: w });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/broadcast", adminOnly, async (req, res) => {
  if (!BOT_TOKEN) return res.status(503).json({ error: "Бот не настроен" });
  const { message, userIds } = req.body || {};
  if (!message?.trim()) return res.status(400).json({ error: "Пустое сообщение" });
  try {
    let targets = userIds?.length ? userIds : [];
    if (!targets.length && pool) {
      const { rows } = await query("SELECT telegram_user_id FROM user_balances LIMIT 1000");
      targets = rows.map(r => r.telegram_user_id);
    }
    let sent = 0, failed = 0;
    for (const uid of targets) {
      const r = await tg("sendMessage", { chat_id: uid, text: message, parse_mode: "Markdown" }).catch(() => ({ ok: false }));
      r.ok ? sent++ : failed++;
      await new Promise(r => setTimeout(r, 35));
    }
    res.json({ ok: true, sent, failed, total: targets.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Payments ──────────────────────────────────────────────────────────────────
const STAR_PACKS = {
  pack_1:     { gameStars: 1,     tgStars: 1,     label: "1 Звезда" },
  pack_500:   { gameStars: 500,   tgStars: 500,   label: "500 Звёзд" },
  pack_1500:  { gameStars: 1500,  tgStars: 1500,  label: "1500 Звёзд" },
  pack_5000:  { gameStars: 5000,  tgStars: 5000,  label: "5000 Звёзд" },
  pack_15000: { gameStars: 15000, tgStars: 15000, label: "15000 Звёзд" },
};

app.post("/api/payments/invoice", async (req, res) => {
  if (!BOT_TOKEN) return res.status(503).json({ error: "TELEGRAM_BOT_TOKEN не задан" });
  const { packId, telegramUserId, customAmount } = req.body || {};
  if (!telegramUserId) return res.status(400).json({ error: "Нет telegramUserId" });
  try {
    let pack, resolvedPackId = packId;
    if (packId === "custom") {
      const amount = Math.floor(Number(customAmount));
      if (!amount || amount < 1 || amount > 100000) return res.status(400).json({ error: "Сумма от 1 до 100 000" });
      pack = { gameStars: amount, tgStars: amount, label: `${amount} Звёзд` };
      resolvedPackId = `custom_${amount}`;
    } else {
      pack = STAR_PACKS[packId];
      if (!pack) return res.status(400).json({ error: "Неверный пак" });
    }
    const payload = `${telegramUserId}:${resolvedPackId}:${Date.now()}`;
    const result = await tg("createInvoiceLink", {
      title: pack.label, description: `Пополнение StreamRush на ${pack.gameStars} ⭐`,
      payload, currency: "XTR", prices: [{ label: pack.label, amount: pack.tgStars }],
    });
    if (!result.ok) return res.status(400).json({ error: result.description || "Ошибка Telegram API" });
    if (pool) {
      await query("INSERT INTO purchases (telegram_user_id,pack_id,game_stars,tg_stars,telegram_payload) VALUES ($1,$2,$3,$4,$5)",
        [String(telegramUserId), resolvedPackId, pack.gameStars, pack.tgStars, payload]).catch(() => {});
    }
    res.json({ invoiceUrl: result.result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/payments/webhook", async (req, res) => {
  res.json({ ok: true });
  try {
    const update = req.body;
    if (update?.pre_checkout_query) {
      await tg("answerPreCheckoutQuery", { pre_checkout_query_id: update.pre_checkout_query.id, ok: true });
      return;
    }
    if (update?.message?.successful_payment && pool) {
      const p = update.message.successful_payment;
      const buyerId = String(update.message.from?.id ?? "");
      // Mark purchase as completed & credit balance
      const { rows } = await query("SELECT * FROM purchases WHERE telegram_payload=$1 AND status='pending' LIMIT 1", [p.invoice_payload]);
      if (rows.length) {
        await query("UPDATE purchases SET status='completed' WHERE telegram_payload=$1 AND status='pending'", [p.invoice_payload]);
        const pur = rows[0];
        await query("INSERT INTO user_balances (telegram_user_id,balance) VALUES ($1,$2) ON CONFLICT (telegram_user_id) DO UPDATE SET balance=user_balances.balance+$2,updated_at=NOW()", [pur.telegram_user_id, pur.game_stars]);
        // 5% referral bonus
        const bonus = Math.floor(pur.game_stars * 0.05);
        if (bonus > 0 && buyerId) {
          const { rows: refs } = await query("SELECT * FROM referrals WHERE referred_id=$1 LIMIT 1", [buyerId]);
          if (refs.length) {
            await query("UPDATE user_balances SET balance=balance+$1,updated_at=NOW() WHERE telegram_user_id=$2", [bonus, refs[0].referrer_id]);
            await query("UPDATE referrals SET total_bonus_earned=total_bonus_earned+$1 WHERE id=$2", [bonus, refs[0].id]);
          }
        }
      }
    }
    // /start command handling
    if (update?.message?.text) {
      const text = update.message.text;
      const chatId = update.message.chat?.id;
      if (chatId && (text === "/start" || text.startsWith("/start ") || text === "/play")) {
        const parts = text.trim().split(" ");
        const startParam = parts[1] ?? "";
        const refCode = startParam.startsWith("ref_") ? startParam.slice(4) : "";
        const domain = process.env.APP_DOMAIN;
        const appUrl = domain ? (refCode ? `https://${domain}/?ref=${refCode}` : `https://${domain}/`) : null;
        const msg = {
          chat_id: chatId,
          text: "🚀 *StreamRush* — казино для стримеров!\n\n5 игр: Краш, Монета, Мины, Колесо, Кости.\nВыводи реальные ⭐ Telegram Stars!",
          parse_mode: "Markdown",
          ...(appUrl ? { reply_markup: { inline_keyboard: [[{ text: "🚀 Играть", web_app: { url: appUrl } }]] } } : {}),
        };
        await tg("sendMessage", msg).catch(() => {});
      }
    }
  } catch (e) { console.error("webhook error:", e.message); }
});

app.get("/api/payments/credits/:userId", async (req, res) => {
  if (!pool) return res.json({ credits: 0, count: 0 });
  try {
    const { rows } = await query("SELECT id,game_stars FROM purchases WHERE telegram_user_id=$1 AND status='completed' AND claimed=0", [req.params.userId]);
    const total = rows.reduce((s, r) => s + r.game_stars, 0);
    if (rows.length) await query("UPDATE purchases SET claimed=1 WHERE telegram_user_id=$1", [req.params.userId]);
    res.json({ credits: total, count: rows.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/payments/setup-webhook", async (req, res) => {
  const domain = process.env.APP_DOMAIN;
  if (!domain) return res.status(500).json({ error: "APP_DOMAIN не задан" });
  try {
    const result = await tg("setWebhook", { url: `https://${domain}/api/payments/webhook` });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Static frontend ────────────────────────────────────────────────────────────
const staticDir = path.join(__dirname, "public");
app.use(express.static(staticDir));
app.get("*", (_req, res) => res.sendFile(path.join(staticDir, "index.html")));

// ── Start ──────────────────────────────────────────────────────────────────────
initDb()
  .then(() => app.listen(PORT, () => console.log(`StreamRush запущен на порту ${PORT}`)))
  .catch((e) => { console.error("Ошибка БД:", e.message); app.listen(PORT, () => console.log(`StreamRush запущен без БД на порту ${PORT}`)); });
