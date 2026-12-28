const MAX_SQUAD_SIZE = 5;
const DAILY_QUORUM = 3;
const SQUAD_BONUS_XP = 250;

const TASK_REWARDS = {
  yt_sub: { reward: 2500, minSeconds: 35 },
  x_follow: { reward: 1500, minSeconds: 12 },
  tg_channel: { reward: 2000, minSeconds: 10 },
};

const CORS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Telegram-Init-Data",
};

const encoder = new TextEncoder();

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function makeCode() {
  return "SQ-" + Math.random().toString(36).slice(2, 7).toUpperCase();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

async function hmacSha256Raw(keyBytes, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return new Uint8Array(sig);
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyTelegramInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  const authDate = Number(params.get("auth_date") || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > maxAgeSec) return null;

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKey = await hmacSha256Raw(encoder.encode("WebAppData"), botToken);
  const computedHex = toHex(await hmacSha256Raw(secretKey, dataCheckString));
  if (!timingSafeEqualHex(computedHex, hash.toLowerCase())) return null;

  const userRaw = params.get("user");
  if (!userRaw) return null;

  try {
    const tgUser = JSON.parse(userRaw);
    if (!tgUser?.id) return null;
    return { id: String(tgUser.id), tgUser };
  } catch {
    return null;
  }
}

async function resolveUser(request, env) {
  const initData = request.headers.get("X-Telegram-Init-Data") || "";
  if (initData && env.BOT_TOKEN) {
    const tgAuth = await verifyTelegramInitData(initData, env.BOT_TOKEN);
    if (tgAuth?.id) return { id: tgAuth.id, source: "telegram" };
  }

  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;

  if (env.DEMO_AUTH === "true" && token.startsWith("demo:")) {
    const id = token.slice(5).replace(/[^a-zA-Z0-9_-]/g, "") || "user_demo";
    return { id, source: "demo" };
  }

  const raw = await env.LEDGER_KV.get(`sess:${token}`);
  return raw ? JSON.parse(raw) : null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const user = await resolveUser(request, env);
    if (!user?.id) return json({ ok: false, error: "Unauthorized" }, 401);

    const userKey = `user:${user.id}`;
    const userRec = JSON.parse((await env.LEDGER_KV.get(userKey)) || "null") || {
      id: user.id,
      xp: 0,
      squadId: null,
      claimedTasks: {},
      claimedQuorumDays: {},
    };

    if (request.method === "GET" && url.pathname === "/state") {
      const squad = userRec.squadId
        ? JSON.parse((await env.LEDGER_KV.get(`squad:${userRec.squadId}`)) || "null")
        : null;
      return json({ ok: true, user: userRec, squad, day: todayKey(), quorumTarget: DAILY_QUORUM });
    }

    if (request.method === "POST" && url.pathname === "/squad/create") {
      if (userRec.squadId) return json({ ok: false, error: "Already in a squad" }, 409);

      const squadId = crypto.randomUUID();
      const code = makeCode();
      const squad = {
        id: squadId,
        code,
        leaderId: user.id,
        members: [user.id],
        maxSize: MAX_SQUAD_SIZE,
        poolXp: 0,
        dailyCompleted: {},
      };

      userRec.squadId = squadId;
      await env.LEDGER_KV.put(`squad:${squadId}`, JSON.stringify(squad));
      await env.LEDGER_KV.put(`squad_code:${code}`, squadId);
      await env.LEDGER_KV.put(userKey, JSON.stringify(userRec));
      return json({ ok: true, squad });
    }

    if (request.method === "POST" && url.pathname === "/squad/join") {
      const { code } = await request.json();
      const cleanCode = String(code || "").trim().toUpperCase();
      const squadId = await env.LEDGER_KV.get(`squad_code:${cleanCode}`);
      if (!squadId) return json({ ok: false, error: "Invalid squad code" }, 404);

      const squad = JSON.parse((await env.LEDGER_KV.get(`squad:${squadId}`)) || "null");
      if (!squad) return json({ ok: false, error: "Squad not found" }, 404);

      if (!squad.members.includes(user.id)) {
        if (squad.members.length >= MAX_SQUAD_SIZE) {
          return json({ ok: false, error: "Squad full (5/5)" }, 409);
        }
        squad.members.push(user.id);
      }

      userRec.squadId = squadId;
      await env.LEDGER_KV.put(`squad:${squadId}`, JSON.stringify(squad));
      await env.LEDGER_KV.put(userKey, JSON.stringify(userRec));
      return json({ ok: true, squad });
    }

    if (request.method === "POST" && url.pathname === "/squad/sync") {
      const { activityType } = await request.json();
      if (!["quiz", "bracket", "task"].includes(activityType)) {
        return json({ ok: false, error: "Invalid activityType" }, 400);
      }
      if (!userRec.squadId) return json({ ok: false, error: "Join or create a squad first" }, 400);

      const squadKey = `squad:${userRec.squadId}`;
      const squad = JSON.parse((await env.LEDGER_KV.get(squadKey)) || "null");
      const day = todayKey();
      const set = new Set(squad.dailyCompleted[day] || []);
      set.add(user.id);
      squad.dailyCompleted[day] = [...set];
      squad.poolXp += 50;

      let bonusAwarded = 0;
      if (set.size >= DAILY_QUORUM && !userRec.claimedQuorumDays[day]) {
        userRec.claimedQuorumDays[day] = true;
        userRec.xp += SQUAD_BONUS_XP;
        squad.poolXp += SQUAD_BONUS_XP;
        bonusAwarded = SQUAD_BONUS_XP;
      }

      await env.LEDGER_KV.put(squadKey, JSON.stringify(squad));
      await env.LEDGER_KV.put(userKey, JSON.stringify(userRec));
      return json({
        ok: true,
        day,
        activeMembersToday: set.size,
        quorumTarget: DAILY_QUORUM,
        bonusAwarded,
        userXp: userRec.xp,
        squadPoolXp: squad.poolXp,
        squad,
      });
    }

    if (request.method === "POST" && url.pathname === "/claim-task") {
      const { taskId, openedAt } = await request.json();
      const task = TASK_REWARDS[taskId];
      if (!task) return json({ ok: false, error: "Invalid taskId" }, 400);
      if (userRec.claimedTasks[taskId]) return json({ ok: false, error: "Already claimed" }, 409);

      const elapsed = Math.floor((Date.now() - Number(openedAt || 0)) / 1000);
      if (!openedAt || elapsed < task.minSeconds) {
        return json({ ok: false, error: `Wait ${task.minSeconds}s before claim` }, 400);
      }

      userRec.claimedTasks[taskId] = new Date().toISOString();
      userRec.xp += task.reward;
      await env.LEDGER_KV.put(userKey, JSON.stringify(userRec));
      return json({ ok: true, taskId, reward: task.reward, xp: userRec.xp });
    }

    return json({ ok: false, error: "Not found" }, 404);
  },
};
