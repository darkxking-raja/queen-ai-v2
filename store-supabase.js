// Online database: Supabase (Postgres for chats, Storage for the owner's files).
// Talks to Supabase with plain fetch, so no extra packages are needed.
import { Readable } from "node:stream";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUCKET = "owner-files";
const enc = encodeURIComponent;

export function supabaseStore(url, key) {
  const base = String(url).trim().replace(/\/+$/, "");
  // The same key goes in both headers. This works for new (sb_secret_...) and legacy (service_role) keys.
  const H = (extra = {}) => ({ apikey: key, Authorization: `Bearer ${key}`, ...extra });

  async function rest(method, pq, body, extra = {}) {
    const r = await fetch(`${base}/rest/v1/${pq}`, {
      method,
      headers: H({ "Content-Type": "application/json", ...extra }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`Supabase ${method} ${pq.split("?")[0]} failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
    return r;
  }
  const json = async (...a) => (await rest(...a)).json();

  async function getAll(pq) {
    const out = [];
    for (let page = 0; page < 50; page++) {
      const rows = await json("GET", `${pq}&limit=1000&offset=${page * 1000}`);
      out.push(...rows);
      if (rows.length < 1000) break;
    }
    return out;
  }
  async function count(chatId) {
    const r = await rest("GET", `messages?chat_id=eq.${enc(chatId)}&select=id&limit=1`, undefined, { Prefer: "count=exact" });
    const total = parseInt(String(r.headers.get("content-range") || "").split("/")[1], 10);
    return Number.isFinite(total) ? total : 0;
  }
  const touch = (id) => rest("PATCH", `chats?id=eq.${enc(id)}`, { updated_at: new Date().toISOString() });

  return {
    kind: "Supabase",

    async listChats(visitorId) {
      const rows = await json("GET", `chats?visitor_id=eq.${enc(visitorId)}&order=updated_at.desc&select=id,title,updated_at`);
      return rows.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updated_at }));
    },
    async getChat(id) {
      if (!UUID.test(id)) return null;
      const rows = await json("GET", `chats?id=eq.${enc(id)}&select=id,visitor_id,title&limit=1`);
      return rows[0] ? { id: rows[0].id, visitorId: rows[0].visitor_id, title: rows[0].title } : null;
    },
    async messagesAfter(id, after) {
      const total = await count(id);
      if (total <= after) return { total, messages: [] };
      const rows = await json("GET", `messages?chat_id=eq.${enc(id)}&order=id.asc&offset=${after}&limit=1000&select=role,content,media`);
      return { total: after + rows.length, messages: rows.map((m) => ({ role: m.role, content: m.content, media: m.media || undefined })) };
    },
    async history(id, n) {
      if (!id) return [];
      const rows = await json("GET", `messages?chat_id=eq.${enc(id)}&role=in.(user,assistant)&order=id.desc&limit=${n}&select=role,content`);
      return rows.reverse();
    },
    async addExchange(id, visitorId, text, reply) {
      if (!id) {
        const rows = await json("POST", "chats", { visitor_id: visitorId, title: text.slice(0, 40) }, { Prefer: "return=representation" });
        id = rows[0].id;
      }
      await rest("POST", "messages", [
        { chat_id: id, role: "user", content: text },
        { chat_id: id, role: "assistant", content: reply },
      ]);
      await touch(id);
      return { chatId: id, total: await count(id) };
    },
    async addOwner(id, { content, media }) {
      await rest("POST", "messages", [{ chat_id: id, role: "owner", content, media: media || null }]);
      await touch(id);
    },
    async findMedia(name, visitorId) {
      const rows = await json("GET", `messages?${enc("media->>file")}=eq.${enc(name)}&select=chat_id,media&limit=1`);
      if (!rows[0]) return null;
      if (visitorId) {
        const own = await json("GET", `chats?id=eq.${enc(rows[0].chat_id)}&visitor_id=eq.${enc(visitorId)}&select=id&limit=1`);
        if (!own.length) return null;
      }
      return rows[0].media;
    },
    async saveFile(name, buffer) {
      const r = await fetch(`${base}/storage/v1/object/${BUCKET}/${enc(name)}`, {
        method: "POST", headers: H({ "Content-Type": "application/octet-stream" }), body: buffer,
      });
      if (!r.ok) throw new Error(`Supabase file upload failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
    },
    async sendFile(req, res, media) {
      const headers = H();
      if (req.headers.range) headers.Range = req.headers.range; // lets videos seek
      const r = await fetch(`${base}/storage/v1/object/authenticated/${BUCKET}/${enc(media.file)}`, { headers });
      if (!r.ok || !r.body) return res.status(r.status === 404 ? 404 : 502).end();
      res.status(r.status);
      for (const h of ["content-length", "content-range", "accept-ranges"]) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      const stream = Readable.fromWeb(r.body);
      stream.on("error", () => res.end());
      stream.pipe(res);
    },
    async adminChats() {
      const chats = await getAll("chats?order=updated_at.desc&select=id,visitor_id,title,created_at,updated_at");
      const msgs = await getAll("messages?order=id.asc&select=chat_id,role,content,media,created_at");
      const by = new Map();
      for (const m of msgs) {
        if (!by.has(m.chat_id)) by.set(m.chat_id, []);
        by.get(m.chat_id).push({ role: m.role, content: m.content, media: m.media || undefined, at: m.created_at });
      }
      return chats.map((c) => ({
        id: c.id, visitorId: c.visitor_id, title: c.title, createdAt: c.created_at, updatedAt: c.updated_at,
        messages: by.get(c.id) || [],
      }));
    },
    // Delete chats (and their files) with no new message for `days` days.
    async cleanup(days) {
      const cutoff = new Date(Date.now() - days * 86400000).toISOString();
      let total = 0;
      for (let i = 0; i < 50; i++) {
        const old = await json("GET", `chats?updated_at=lt.${enc(cutoff)}&select=id&limit=100`);
        if (!old.length) break;
        const ids = old.map((c) => c.id).join(",");
        const withMedia = await json("GET", `messages?chat_id=in.(${ids})&media=not.is.null&select=media`);
        const names = withMedia.map((m) => m.media && m.media.file).filter(Boolean);
        if (names.length) {
          const r = await fetch(`${base}/storage/v1/object/${BUCKET}`, {
            method: "DELETE", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ prefixes: names }),
          });
          if (!r.ok) console.error("Could not delete old files:", r.status);
        }
        await rest("DELETE", `chats?id=in.(${ids})`); // messages are deleted with their chat
        total += old.length;
      }
      return total;
    },
  };
}
