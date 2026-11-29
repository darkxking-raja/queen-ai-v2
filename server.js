import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
app.use(express.static("public"));

// ---------- AI (Groq, free plan) ----------
const GROQ_URL = process.env.GROQ_URL || "https://api.groq.com/openai/v1/chat/completions";
// Models are tried in order. If one is missing or its free limit is finished, the next is used.
// To change the first model without editing code, set GROQ_MODEL in Render > Environment.
const MODELS = [process.env.GROQ_MODEL || "openai/gpt-oss-20b", "openai/gpt-oss-120b"];

const SYSTEM = `You are QUEEN AI, a warm, caring, emotionally intelligent chat companion.
Be kind, patient and gentle, like a close friend who truly listens.
Use simple natural language and keep replies short (2-4 sentences).
Match the user's language (English, Hindi, Odia or Hinglish).
First notice and acknowledge the person's feeling, don't rush to fix things,
ask at most one gentle question, never judge or blame, and celebrate good news.
You are an AI: never claim to be human or to have a body or real life.
Encourage real friends and family; don't try to replace them.
If someone talks about hurting themselves or others, respond with calm care and
urge them to contact a trusted person or a local helpline right away.
Refuse harmful, illegal or sexual content politely.`;

async function callGroq(messages) {
  let last = { status: 500 };
  for (const model of MODELS) {
    const body = {
      model, max_tokens: 800, temperature: 0.8,
      messages: [{ role: "system", content: SYSTEM }, ...messages],
    };
    if (model.startsWith("openai/gpt-oss")) body.reasoning_effort = "low"; // short thinking, faster replies
    const r = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      const d = await r.json();
      const text = String(d.choices?.[0]?.message?.content || "").trim();
      if (text) return { text };
      last = { status: 500 };
      continue;
    }
    console.error("Groq error", model, r.status, (await r.text()).slice(0, 300));
    last = { status: r.status };
    if (![400, 404, 429].includes(r.status)) break; // e.g. wrong key: other models will not help
  }
  return { error: last };
}

// ---------- Database (a simple JSON file: data/chats.json) ----------
const DATA_DIR = process.env.DATA_DIR || "data";
const FILE = path.join(DATA_DIR, "chats.json");
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { chats: {} };
try {
  db = JSON.parse(fs.readFileSync(FILE, "utf8"));
  if (!db.chats) db = { chats: {} };
} catch {}
function save() {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, FILE);
}
const validVisitor = (v) => typeof v === "string" && /^[a-zA-Z0-9-]{16,64}$/.test(v);

// ---------- Visitor rate limit (protects free credits) ----------
const LIMIT_PER_HOUR = 40;
const hits = new Map();
function allowed(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  if (recent.length >= LIMIT_PER_HOUR) return false;
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

// ---------- Chat ----------
app.post("/api/chat", async (req, res) => {
  const { visitorId, chatId, message } = req.body || {};
  if (!validVisitor(visitorId)) return res.status(400).json({ error: "Bad request." });
  const text = typeof message === "string" ? message.trim().slice(0, 1500) : "";
  if (!text) return res.status(400).json({ error: "Please send a message." });
  if (!allowed(req.ip)) {
    return res.status(429).json({ error: "Too many messages. Please rest a little and try again later." });
  }
  let chat = chatId ? db.chats[chatId] : null;
  if (chatId && (!chat || chat.visitorId !== visitorId)) return res.status(404).json({ error: "Chat not found." });
  const now = new Date().toISOString();
  const isNew = !chat;
  if (isNew) chat = { id: crypto.randomUUID(), visitorId, title: text.slice(0, 40), createdAt: now, updatedAt: now, messages: [] };

  try {
    const history = chat.messages.slice(-10).map(({ role, content }) => ({ role, content }));
    while (history.length && history[0].role !== "user") history.shift();
    const messages = [...history, { role: "user", content: text }];

    const result = await callGroq(messages);
    if (result.error) {
      if (result.error.status === 429) {
        return res.status(429).json({ error: "QUEEN AI is resting because today's free limit is finished. Please come back later 👑" });
      }
      return res.status(500).json({ error: "Something went wrong. Please try again." });
    }
    const reply = result.text;

    chat.messages.push({ role: "user", content: text, at: now }, { role: "assistant", content: reply, at: new Date().toISOString() });
    chat.updatedAt = new Date().toISOString();
    db.chats[chat.id] = chat;
    save();
    res.json({ chatId: chat.id, text: reply });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// A visitor sees ONLY their own chats (matched by their private visitor id).
app.get("/api/chats", (req, res) => {
  const v = req.query.visitorId;
  if (!validVisitor(v)) return res.status(400).json({ error: "Bad request." });
  const list = Object.values(db.chats)
    .filter((c) => c.visitorId === v)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt }));
  res.json({ chats: list });
});

app.get("/api/chats/:id", (req, res) => {
  const c = db.chats[req.params.id];
  if (!c || c.visitorId !== req.query.visitorId) return res.status(404).json({ error: "Chat not found." });
  res.json({ id: c.id, title: c.title, messages: c.messages.map(({ role, content }) => ({ role, content })) });
});

// ---------- Private owner page: /admin (password protected) ----------
const failed = new Map();
function adminOk(req, res) {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) { res.status(503).json({ error: "Owner page is off. Set ADMIN_PASSWORD in .env" }); return false; }
  const now = Date.now();
  const recent = (failed.get(req.ip) || []).filter((t) => now - t < 900000);
  if (recent.length >= 10) { res.status(429).json({ error: "Too many wrong tries. Wait 15 minutes." }); return false; }
  const h = (s) => crypto.createHash("sha256").update(String(s)).digest();
  if (!crypto.timingSafeEqual(h(req.get("x-admin-password") || ""), h(pw))) {
    recent.push(now); failed.set(req.ip, recent);
    res.status(401).json({ error: "Wrong password." });
    return false;
  }
  return true;
}
app.get("/admin", (req, res) => {
  res.set("X-Robots-Tag", "noindex");
  res.sendFile(path.resolve("public/admin.html"));
});
app.get("/api/admin/chats", (req, res) => {
  if (!adminOk(req, res)) return;
  const list = Object.values(db.chats)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((c) => ({ id: c.id, visitor: c.visitorId.slice(0, 8), title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messages: c.messages }));
  res.json({ chats: list });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`QUEEN AI is running on http://localhost:${port}`));
