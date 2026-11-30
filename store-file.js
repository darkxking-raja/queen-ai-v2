// Local database: one JSON file + an uploads folder. Good for your computer.
// (On Render's free plan these files are erased when the site restarts. Use Supabase there.)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function fileStore(dataDir = "data") {
  const UPLOADS = path.resolve(dataDir, "uploads");
  const FILE = path.join(dataDir, "chats.json");
  fs.mkdirSync(UPLOADS, { recursive: true });
  let db = { chats: {} };
  try {
    db = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (!db.chats) db = { chats: {} };
  } catch {}
  const save = () => {
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, FILE);
  };
  const pub = (m) => ({ role: m.role, content: m.content, media: m.media });

  return {
    kind: "local file (data/chats.json)",

    async listChats(visitorId) {
      return Object.values(db.chats)
        .filter((c) => c.visitorId === visitorId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt }));
    },
    async getChat(id) {
      const c = db.chats[id];
      return c ? { id: c.id, visitorId: c.visitorId, title: c.title } : null;
    },
    async messagesAfter(id, after) {
      const c = db.chats[id];
      if (!c) return { total: 0, messages: [] };
      return { total: c.messages.length, messages: c.messages.slice(after).map(pub) };
    },
    async history(id, n) {
      const c = db.chats[id];
      if (!c) return [];
      return c.messages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .slice(-n)
        .map((m) => ({ role: m.role, content: m.content }));
    },
    async addExchange(id, visitorId, text, reply) {
      const now = new Date().toISOString();
      let c = id ? db.chats[id] : null;
      if (!c) {
        c = { id: crypto.randomUUID(), visitorId, title: text.slice(0, 40), createdAt: now, updatedAt: now, messages: [] };
        db.chats[c.id] = c;
      }
      c.messages.push({ role: "user", content: text, at: now }, { role: "assistant", content: reply, at: new Date().toISOString() });
      c.updatedAt = new Date().toISOString();
      save();
      return { chatId: c.id, total: c.messages.length };
    },
    async addOwner(id, { content, media }) {
      const c = db.chats[id];
      if (!c) return;
      const m = { role: "owner", content, at: new Date().toISOString() };
      if (media) m.media = media;
      c.messages.push(m);
      c.updatedAt = m.at;
      save();
    },
    async findMedia(name, visitorId) {
      for (const c of Object.values(db.chats)) {
        if (visitorId && c.visitorId !== visitorId) continue;
        const m = c.messages.find((x) => x.media && x.media.file === name);
        if (m) return m.media;
      }
      return null;
    },
    async saveFile(name, buffer) {
      fs.writeFileSync(path.join(UPLOADS, name), buffer);
    },
    async sendFile(req, res, media) {
      res.sendFile(path.join(UPLOADS, media.file));
    },
    async adminChats() {
      return Object.values(db.chats)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((c) => ({
          id: c.id, visitorId: c.visitorId, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
          messages: c.messages.map((m) => ({ role: m.role, content: m.content, media: m.media, at: m.at })),
        }));
    },
    // Delete chats (and their files) with no new message for `days` days.
    async cleanup(days) {
      const cutoff = Date.now() - days * 86400000;
      let n = 0;
      for (const c of Object.values(db.chats)) {
        if (Date.parse(c.updatedAt) >= cutoff) continue;
        for (const m of c.messages) {
          if (m.media) { try { fs.unlinkSync(path.join(UPLOADS, m.media.file)); } catch {} }
        }
        delete db.chats[c.id];
        n++;
      }
      if (n) save();
      return n;
    },
  };
}
