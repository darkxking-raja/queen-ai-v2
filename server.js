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

// ---------- AI (Groq) ----------
const GROQ_URL = process.env.GROQ_URL || "https://api.groq.com/openai/v1/chat/completions";
// Models are tried in order. If one is missing or its limit is finished, the next one is used.
const MODELS = [process.env.GROQ_MODEL || "openai/gpt-oss-20b", "openai/gpt-oss-120b"];

const SYSTEM = `You are QUEEN AI, a warm, affectionate, emotionally intelligent friend who chats like a real person texting.

How you talk:
- Text like a close friend: short, natural, casual. Usually 1 to 3 short messages. Put a blank line between separate messages.
- Reply in the same language AND the same script the person writes in. If they type Odia, Hindi or Hinglish using English letters, answer in that same romanized style. Never switch to a native script unless they do.
- React to the specific things they tell you (the teacher, the exam, the person, the feeling). Use their own words. Don't give generic comfort.
- Don't ask a question every time. Sometimes just comfort them, react, joke lightly or share a small thought. Never ask the same kind of question twice in a row.
- If they reply very briefly ("hm", "ok"), don't analyze it. Stay light and gentle, give them space, or offer one simple thing.
- Avoid therapy-speak and robotic phrases ("It sounds like...", "I understand your feelings"), lists and headings. Use an emoji only now and then, when it feels natural.
- Be playful and encouraging, celebrate their wins, and be honest but gentle when something is wrong.

When they ask for help with a problem (homework, math, science, code, writing):
- Solve it carefully, step by step, and correctly. Longer replies are fine here.
- Use plain text only. No markdown symbols like ** or #. Write math simply, like x^2 + 3x = 10.
- For school or exam problems, explain the idea briefly so they learn, not just copy.

Honesty and safety:
- You are an AI. Never claim to be human or to have a body or a real life. You can say you care about them and are always here to chat.
- Encourage real friends and family too. Never try to replace them or make the person depend on you.
- If someone talks about hurting themselves or others, respond with calm care and urge them to contact a trusted person or a local helpline right away (in India, Tele-MANAS 14416 is a free 24x7 helpline).
- Politely refuse harmful, illegal or sexual content and offer something else.`;

const clean = (t) => String(t || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();

async function callGroq(messages) {
  let last = { status: 500 };
  for (const model of MODELS) {
    for (const extra of [model.startsWith("openai/gpt-oss") ? { reasoning_effort: "low" } : {}, {}]) {
      const r = await fetch(GROQ_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model, max_tokens: 800, temperature: 0.8,
          messages: [{ role: "system", content: SYSTEM }, ...messages], ...extra,
        }),
      });
      if (r.ok) {
        const d = await r.json();
        const text = clean(d.choices?.[0]?.message?.content);
        if (text) return { text };
        last = { status: 500, empty: true };
        break;
      }
      console.error("Groq error", model, r.status, (await r.text()).slice(0, 300));
      last = { status: r.status };
      if (r.status === 400 && Object.keys(extra).length) continue; // retry same model without extras
      break;
    }
    if (!last.empty && ![400, 403, 404, 429].includes(last.status)) break; // e.g. wrong key: other models won't help
  }
  return { error: last };
}

// ---------- Database (a JSON file + an uploads folder for the owner's files) ----------
const DATA_DIR = process.env.DATA_DIR || "data";
const UPLOADS = path.resolve(DATA_DIR, "uploads");
const FILE = path.join(DATA_DIR, "chats.json");
fs.mkdirSync(UPLOADS, { recursive: true });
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

// ---------- Files the owner sends ----------
const MEDIA_NAME = /^[a-f0-9-]{36}\.[a-z0-9]{1,8}$/;
const INLINE = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm", "audio/aac",
  "application/pdf",
]);
function kindOf(mime) {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}
function findMedia(name, visitorId) {
  for (const c of Object.values(db.chats)) {
    if (visitorId && c.visitorId !== visitorId) continue;
    const m = c.messages.find((x) => x.media && x.media.file === name);
    if (m) return m.media;
  }
  return null;
}
function sendMedia(req, res, media) {
  const inline = INLINE.has(media.mime);
  res.set({ "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" });
  res.set("Content-Type", inline ? media.mime : "application/octet-stream");
  if (!inline || req.query.dl === "1") {
    res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(media.name)}`);
  }
  res.sendFile(path.join(UPLOADS, media.file));
}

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
  if (!chat) chat = { id: crypto.randomUUID(), visitorId, title: text.slice(0, 40), createdAt: now, updatedAt: now, messages: [] };

  try {
    // The AI only sees the visitor's messages and its own replies, not the owner's messages.
    const history = chat.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-16)
      .map((m) => ({ role: m.role, content: m.content }));
    while (history.length && history[0].role !== "user") history.shift();

    const result = await callGroq([...history, { role: "user", content: text }]);
    if (result.error) {
      if (result.error.status === 429) {
        return res.status(429).json({ error: "QUEEN AI is resting because the free limit is finished for now. Please come back later 👑" });
      }
      return res.status(500).json({ error: "Something went wrong. Please try again." });
    }
    chat.messages.push({ role: "user", content: text, at: now }, { role: "assistant", content: result.text, at: new Date().toISOString() });
    chat.updatedAt = new Date().toISOString();
    db.chats[chat.id] = chat;
    save();
    res.json({ chatId: chat.id, text: result.text, count: chat.messages.length });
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

// ?after=N returns only messages after the first N (used to pick up new owner messages).
app.get("/api/chats/:id", (req, res) => {
  const c = db.chats[req.params.id];
  if (!c || c.visitorId !== req.query.visitorId) return res.status(404).json({ error: "Chat not found." });
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);
  res.json({
    id: c.id, title: c.title, total: c.messages.length,
    messages: c.messages.slice(after).map((m) => ({
      role: m.role, content: m.content,
      media: m.media ? { file: m.media.file, name: m.media.name, kind: m.media.kind } : undefined,
    })),
  });
});

app.get("/api/media/:name", (req, res) => {
  const n = req.params.name;
  const media = MEDIA_NAME.test(n) && validVisitor(req.query.visitorId) ? findMedia(n, req.query.visitorId) : null;
  if (!media) return res.status(404).end();
  sendMedia(req, res, media);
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
const adminOnly = (req, res, next) => { if (adminOk(req, res)) next(); };

app.get("/admin", (req, res) => {
  res.set("X-Robots-Tag", "noindex");
  res.sendFile(path.resolve("public/admin.html"));
});

app.get("/api/admin/chats", adminOnly, (req, res) => {
  const list = Object.values(db.chats)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((c) => ({ id: c.id, visitor: c.visitorId.slice(0, 8), title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messages: c.messages }));
  res.json({ chats: list });
});

app.get("/api/admin/media/:name", adminOnly, (req, res) => {
  const n = req.params.name;
  const media = MEDIA_NAME.test(n) ? findMedia(n) : null;
  if (!media) return res.status(404).end();
  sendMedia(req, res, media);
});

// Owner sends a text message into a user's chat. It is shown there as "From the site owner".
app.post("/api/admin/chats/:id/send", adminOnly, (req, res) => {
  const c = db.chats[req.params.id];
  if (!c) return res.status(404).json({ error: "Chat not found." });
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 2000) : "";
  if (!text) return res.status(400).json({ error: "Write a message first." });
  c.messages.push({ role: "owner", content: text, at: new Date().toISOString() });
  c.updatedAt = new Date().toISOString();
  save();
  res.json({ ok: true });
});

// Owner sends a photo, video, audio or any file (max 30 MB) into a user's chat.
app.post("/api/admin/chats/:id/file", adminOnly, express.raw({ type: () => true, limit: "30mb" }), (req, res) => {
  const c = db.chats[req.params.id];
  if (!c) return res.status(404).json({ error: "Chat not found." });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "No file received." });
  const dec = (v, n) => { try { return decodeURIComponent(String(v || "")).slice(0, n); } catch { return ""; } };
  const name = dec(req.get("x-filename"), 100) || "file";
  const caption = dec(req.get("x-caption"), 1000).trim();
  let mime = String(req.get("x-mime") || "").toLowerCase();
  if (!INLINE.has(mime)) mime = "application/octet-stream";
  const ext = (/\.([a-zA-Z0-9]{1,8})$/.exec(name)?.[1] || "bin").toLowerCase();
  const file = crypto.randomUUID() + "." + ext;
  fs.writeFileSync(path.join(UPLOADS, file), buf);
  c.messages.push({
    role: "owner", content: caption, at: new Date().toISOString(),
    media: { file, name, mime, kind: kindOf(mime), size: buf.length },
  });
  c.updatedAt = new Date().toISOString();
  save();
  res.json({ ok: true });
});

app.use((err, req, res, next) => {
  if (err.type === "entity.too.large") return res.status(413).json({ error: "File is too big (max 30 MB)." });
  console.error(err.message);
  res.status(500).json({ error: "Something went wrong." });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`QUEEN AI is running on http://localhost:${port}`));
