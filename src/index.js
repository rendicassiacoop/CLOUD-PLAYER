// ICMS API - Cloudflare Worker
// Membaca Google Sheets (hanya baca) memakai akun layanan (service account).
// Secret yang dibutuhkan (isi di Cloudflare, jangan di kode):
//   GOOGLE_SERVICE_ACCOUNT_EMAIL  -> nilai "client_email" dari file kunci JSON
//   GOOGLE_PRIVATE_KEY            -> nilai "private_key" dari file kunci JSON
// Opsional: variabel ALLOWED_ORIGIN, hanya jika halaman ICMS ditaruh di alamat lain.
// Dengan paket ini halaman dan API ada di satu alamat, jadi tidak perlu diisi.

const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
let cache = { token: null, exp: 0 };

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (s) => b64url(new TextEncoder().encode(s));

function pemToBuf(pem) {
  const b64 = pem.replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function getToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cache.token && cache.exp - 60 > now) return cache.token;
  const header = { alg: "RS256", typ: "JWT" };
  const claim = {
    iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    scope: SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };
  const unsigned = enc(JSON.stringify(header)) + "." + enc(JSON.stringify(claim));
  let sig;
  try {
    const key = await crypto.subtle.importKey(
      "pkcs8", pemToBuf(env.GOOGLE_PRIVATE_KEY),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  } catch (e) {
    throw new ApiError(500, "GOOGLE_PRIVATE_KEY tidak bisa dibaca. Salin ulang nilai private_key utuh, dari BEGIN sampai END.");
  }
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + b64url(sig),
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ApiError(401, "Google menolak kunci akun layanan (" + (j.error || "error") +
      "). Periksa GOOGLE_SERVICE_ACCOUNT_EMAIL dan GOOGLE_PRIVATE_KEY.");
  }
  cache = { token: j.access_token, exp: now + (j.expires_in || 3600) };
  return cache.token;
}

function mapGoogle(status, j, env) {
  const m = (j && j.error && j.error.message) || "";
  if (/has not been used|is disabled|not been enabled/i.test(m))
    return new ApiError(403, "Google Sheets API belum diaktifkan di project Google Cloud Anda.");
  if (/not supported for this document/i.test(m))
    return new ApiError(400, "File ini bukan Google Sheets asli (kemungkinan file Excel di Drive). Buka file, lalu pilih File > Save as Google Sheets.");
  if (status === 403)
    return new ApiError(403, "Akun layanan belum punya akses. Bagikan spreadsheet ke " +
      (env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "email akun layanan") + " dengan akses Viewer.");
  if (status === 404)
    return new ApiError(404, "Spreadsheet tidak ditemukan. Periksa Spreadsheet ID.");
  if (status === 400 && /Unable to parse range|not found/i.test(m))
    return new ApiError(400, "Nama tab tidak ditemukan. Periksa penulisan nama tab.");
  return new ApiError(status, "Google menolak permintaan: " + (m || "kesalahan tidak diketahui") + ".");
}

async function gs(env, path) {
  const token = await getToken(env);
  const r = await fetch("https://sheets.googleapis.com/v4/spreadsheets/" + path, {
    headers: { Authorization: "Bearer " + token },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw mapGoogle(r.status, j, env);
  return j;
}

function needDB(env) {
  if (!env.DB) throw new ApiError(500, "Database D1 belum disambungkan. Ikuti langkah Database di README.");
}
async function readState(env) {
  needDB(env);
  try {
    return await env.DB.prepare("SELECT value, updated_at FROM app_state WHERE key = 'config'").first();
  } catch (e) {
    throw new ApiError(500, "Tabel database belum dibuat. Jalankan isi schema.sql di Console D1.");
  }
}
async function saveState(env, req) {
  const raw = await req.text();
  if (raw.length > 400000) throw new ApiError(413, "Konfigurasi terlalu besar.");
  let body;
  try { body = JSON.parse(raw); } catch (e) { throw new ApiError(400, "Format data tidak valid."); }
  const st = body && body.state;
  if (!st || typeof st !== "object" || !Array.isArray(st.conns) || st.conns.length > 500)
    throw new ApiError(400, "Isi konfigurasi tidak valid.");
  const conflict = () => new ApiError(409, "Konfigurasi sudah diubah pengguna lain. Muat ulang halaman, lalu ulangi perubahan Anda.");
  const row = await readState(env);
  const now = new Date().toISOString();
  const value = JSON.stringify(st);
  if (row) {
    if ((body.base || null) !== row.updated_at) throw conflict();
    const r = await env.DB.prepare("UPDATE app_state SET value = ?1, updated_at = ?2 WHERE key = 'config' AND updated_at = ?3")
      .bind(value, now, row.updated_at).run();
    if (!r.meta || r.meta.changes !== 1) throw conflict();
  } else {
    try {
      await env.DB.prepare("INSERT INTO app_state (key, value, updated_at) VALUES ('config', ?1, ?2)").bind(value, now).run();
    } catch (e) { throw conflict(); }
  }
  const summary = "koneksi " + st.conns.length + ", kpi " + Object.keys(st.kcfg || {}).length + ", modul " + Object.keys(st.mcfg || {}).length;
  await env.DB.prepare("INSERT INTO config_history (saved_at, size, summary) VALUES (?1, ?2, ?3)").bind(now, value.length, summary).run().catch(() => {});
  await env.DB.prepare("DELETE FROM config_history WHERE id <= (SELECT MAX(id) FROM config_history) - 500").run().catch(() => {});
  return { ok: true, updated_at: now };
}

async function testConnection(env, body) {
  // Boleh menempel ID saja, atau seluruh alamat (URL) spreadsheet.
  const raw = String(body.spreadsheetId || "").trim();
  const found = raw.match(/\/d\/([A-Za-z0-9_-]+)/);
  const id = found ? found[1] : raw;
  const tab = String(body.tab || "").trim();
  if (!/^[A-Za-z0-9_-]{20,}$/.test(id))
    throw new ApiError(400, "Spreadsheet ID tidak valid. Isi hanya bagian di antara /d/ dan /edit pada URL.");
  if (!tab) throw new ApiError(400, "Nama tab belum diisi.");
  const meta = await gs(env, encodeURIComponent(id) + "?fields=properties.title,sheets.properties.title");
  const tabs = (meta.sheets || []).map((s) => s.properties.title);
  if (!tabs.includes(tab))
    throw new ApiError(404, 'Tab "' + tab + '" tidak ada. Tab yang tersedia: ' + tabs.join(", ") + ".");
  const range = encodeURIComponent("'" + tab.replace(/'/g, "''") + "'!1:1");
  const v = await gs(env, encodeURIComponent(id) + "/values/" + range);
  const headers = (v.values && v.values[0]) || [];
  return { ok: true, title: meta.properties.title, tabs, headers };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = env.ALLOWED_ORIGIN || "";
    const reqOrigin = req.headers.get("Origin") || "";
    let sameSite = false;
    try { sameSite = new URL(reqOrigin).host === url.host; } catch (e) { /* tidak ada Origin */ }
    const allowed = sameSite || (!!origin && reqOrigin === origin);
    const cors = {
      "Access-Control-Allow-Origin": allowed ? reqOrigin : origin || "null",
      "Access-Control-Allow-Methods": "POST, GET, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    const send = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!url.pathname.startsWith("/api/"))
      return env.ASSETS ? env.ASSETS.fetch(req) : send({ ok: false, message: "Rute tidak ditemukan." }, 404);
    try {
      if (url.pathname === "/api/health")
        return send({ ok: true, configured: !!(env.GOOGLE_SERVICE_ACCOUNT_EMAIL && env.GOOGLE_PRIVATE_KEY) });
      if (url.pathname === "/api/sheets/test" && req.method === "POST") {
        if (!env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !env.GOOGLE_PRIVATE_KEY)
          throw new ApiError(500, "Secret GOOGLE_SERVICE_ACCOUNT_EMAIL atau GOOGLE_PRIVATE_KEY belum diisi di Cloudflare.");
        if (!allowed) throw new ApiError(403, "Asal permintaan tidak diizinkan.");
        const body = await req.json().catch(() => ({}));
        return send(await testConnection(env, body));
      }
      if (url.pathname === "/api/state" && req.method === "GET") {
        const row = await readState(env);
        return send({ ok: true, state: row ? JSON.parse(row.value) : null, updated_at: row ? row.updated_at : null });
      }
      if (url.pathname === "/api/state" && req.method === "PUT") {
        if (!allowed) throw new ApiError(403, "Asal permintaan tidak diizinkan.");
        return send(await saveState(env, req));
      }
      return send({ ok: false, message: "Rute tidak ditemukan." }, 404);
    } catch (e) {
      if (e instanceof ApiError) return send({ ok: false, message: e.message }, e.status);
      return send({ ok: false, message: "Kesalahan internal Worker." }, 500);
    }
  },
};
