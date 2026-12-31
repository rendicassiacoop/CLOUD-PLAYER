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
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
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
async function saveState(env, req, a) {
  const raw = await req.text();
  if (raw.length > 400000) throw new ApiError(413, "Konfigurasi terlalu besar.");
  let body;
  try { body = JSON.parse(raw); } catch (e) { throw new ApiError(400, "Format data tidak valid."); }
  const st = body && body.state;
  if (!st || typeof st !== "object" || !Array.isArray(st.conns) || st.conns.length > 500)
    throw new ApiError(400, "Isi konfigurasi tidak valid.");
  if (!canWrite(a)) throw new ApiError(403, "Peran Anda hanya dapat melihat data, tidak dapat mengubah pengaturan.");
  const conflict = () => new ApiError(409, "Konfigurasi sudah diubah pengguna lain. Muat ulang halaman, lalu ulangi perubahan Anda.");
  const row = await readState(env);
  const now = new Date().toISOString();
  const final = (a.enforced && a.role !== "super_admin") ? mergeState(row ? JSON.parse(row.value) : null, st, a) : st;
  const value = JSON.stringify(final);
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
  const summary = "koneksi " + final.conns.length + ", kpi " + Object.keys(final.kcfg || {}).length + ", modul " + Object.keys(final.mcfg || {}).length;
  await env.DB.prepare("INSERT INTO config_history (saved_at, size, summary) VALUES (?1, ?2, ?3)").bind(now, value.length, summary).run().catch(() => {});
  await env.DB.prepare("DELETE FROM config_history WHERE id <= (SELECT MAX(id) FROM config_history) - 500").run().catch(() => {});
  await logAct(env, a, "Simpan konfigurasi", summary);
  return { ok: true, updated_at: now };
}

// ---------- Penghitung KPI ----------
const MONTHS = { jan:0, januari:0, feb:1, februari:1, mar:2, maret:2, apr:3, april:3, mei:4, may:4, jun:5, juni:5,
  jul:6, juli:6, agu:7, agt:7, agustus:7, aug:7, sep:8, sept:8, september:8, okt:9, oktober:9, oct:9,
  nov:10, november:10, des:11, desember:11, dec:11 };
const sheetCache = new Map();
async function cached(key, ttl, fn) {
  const now = Date.now(), h = sheetCache.get(key);
  if (h && now - h.t < ttl) return h.v;
  const v = await fn();
  sheetCache.set(key, { t: now, v });
  if (sheetCache.size > 200) sheetCache.delete(sheetCache.keys().next().value);
  return v;
}
const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().toLowerCase();
const colL = (i) => { let r = ""; i++; while (i > 0) { const m = (i - 1) % 26; r = String.fromCharCode(65 + m) + r; i = Math.floor((i - 1) / 26); } return r; };
const idOf = (v) => { v = String(v || "").trim(); const m = v.match(/\/d\/([A-Za-z0-9_-]+)/); return m ? m[1] : v; };

function parseNum(v) {
  if (typeof v === "number") return v;
  let s = String(v == null ? "" : v).replace(/\s|rp|kg|%/gi, "");
  if (!s || s === "-") return null;
  const c = s.includes(","), d = s.includes(".");
  if (c && d) s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (c) s = s.replace(",", ".");
  else if (d && /^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function parseDate(v) {
  v = String(v == null ? "" : v).trim();
  let m;
  if ((m = v.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/))) return { y: +m[3], mo: +m[2] - 1 };
  if ((m = v.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/))) return { y: +m[1], mo: +m[2] - 1 };
  if ((m = v.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2})$/))) return { y: 2000 + Number(m[3]), mo: +m[2] - 1 };
  if ((m = v.match(/(\d{1,2})[\/\-.\s]([A-Za-z]{3,})[\/\-.\s,]*(\d{2,4})/)) && MONTHS[m[2].toLowerCase()] !== undefined) {
    const y = Number(m[3]);
    return { y: y < 100 ? 2000 + y : y, mo: MONTHS[m[2].toLowerCase()] };
  }
  if ((m = v.match(/^([A-Za-z]+)\s+(\d{4})/)) && MONTHS[m[1].toLowerCase()] !== undefined) return { y: +m[2], mo: MONTHS[m[1].toLowerCase()] };
  return null;
}

async function loadCols(env, idRaw, tab, names) {
  const id = idOf(idRaw);
  if (!/^[A-Za-z0-9_-]{20,}$/.test(id)) throw new ApiError(400, "Spreadsheet ID tidak valid.");
  const q = "'" + String(tab).replace(/'/g, "''") + "'";
  const hdr = await cached("h|" + id + "|" + tab, 30000, async () => {
    const v = await gs(env, encodeURIComponent(id) + "/values/" + encodeURIComponent(q + "!1:1"));
    return (v.values && v.values[0]) || [];
  });
  const idx = new Map();
  hdr.forEach((h, i) => { if (!idx.has(norm(h))) idx.set(norm(h), i); });
  const missing = names.filter((n) => !idx.has(norm(n)));
  if (missing.length)
    throw new ApiError(400, 'Kolom "' + missing[0] + '" tidak ditemukan di tab "' + tab + '". Kolom yang ada: ' +
      hdr.map((h) => String(h).replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 40).join(", ") + ".");
  const uniq = [...new Set(names.map(norm))];
  const use = uniq.length ? uniq.map((n) => idx.get(n)) : [0];
  const qs = "majorDimension=COLUMNS&valueRenderOption=FORMATTED_VALUE&" +
    use.map((i) => "ranges=" + encodeURIComponent(q + "!" + colL(i) + "2:" + colL(i))).join("&");
  const res = await cached("d|" + id + "|" + tab + "|" + use.join(","), 30000, () => gs(env, encodeURIComponent(id) + "/values:batchGet?" + qs));
  const data = new Map();
  let n = 0;
  use.forEach((ci, k) => {
    const col = (res.valueRanges && res.valueRanges[k] && res.valueRanges[k].values && res.valueRanges[k].values[0]) || [];
    data.set(ci, col);
    if (col.length > n) n = col.length;
  });
  return { get: (name) => data.get(idx.get(norm(name))) || [], n };
}

async function computeSpec(env, spec, period) {
  const view = (spec.view === "bar" || spec.view === "line") ? "bulan" : spec.view === "kat" ? "kat" : spec.view === "list" ? "list" : "";
  const how = view === "list" ? "Hitung nilai unik" : spec.how, pooled = !(spec.merge === "Jumlahkan hasil tiap sumber" && how !== "Rata-rata");
  const useDate = period && Number.isInteger(period.y) && period.y > 0;
  const months = (period && Array.isArray(period.months)) ? period.months : [];
  const agg = { sum: 0, cnt: 0, count: 0, set: new Set(), skipped: 0, baddate: 0, nodate: false, perSrc: 0 };
  const mk = () => ({ sum: 0, cnt: 0, count: 0, set: new Set() });
  const mon = view === "bulan" ? Array.from({ length: 12 }, mk) : null;
  const cats = view === "kat" ? new Map() : null;
  const lst = view === "list" ? new Map() : null;
  const catCol = view === "kat" ? String(spec.cat || "").trim() : "";
  if (view === "kat" && !catCol) throw new ApiError(400, "Kolom kategori untuk grafik belum diisi.");
  if (!Array.isArray(spec.srcs) || !spec.srcs.length) throw new ApiError(400, "Belum ada sumber.");
  for (const src of spec.srcs) {
    const col = src.col && src.col !== "semua baris" ? src.col : "";
    if (!col && how !== "Hitung baris") throw new ApiError(400, "Kolom yang dihitung belum diisi.");
    if (view === "bulan" && !src.dc) throw new ApiError(400, "Grafik per bulan memerlukan Kolom tanggal. Isi di Atur sumber.");
    const hasF = !!(src.fc && String(src.fv || "").trim());
    const names = [col, hasF ? src.fc : "", src.dc, catCol].filter(Boolean);
    const { get, n } = await loadCols(env, src.id, src.tab, names);
    const C = col ? get(col) : [], F = hasF ? get(src.fc) : [], D = src.dc ? get(src.dc) : [], K = catCol ? get(catCol) : [];
    if (!src.dc) agg.nodate = true;
    const local = mk();
    const fv = norm(src.fv);
    for (let i = 0; i < n; i++) {
      if (hasF && norm(F[i]) !== fv) continue;
      let d = null, inYear = true, inMonths = true;
      if (src.dc && useDate) {
        d = parseDate(D[i]);
        if (!d) { if (norm(D[i])) agg.baddate++; continue; }
        inYear = d.y === period.y;
        inMonths = !months.length || months.indexOf(d.mo) >= 0;
      }
      const forHead = inYear && inMonths;
      const forMon = !!(mon && d && inYear);
      if (!forHead && !forMon) continue;
      let x = null, v = "", ok = true;
      if (how === "Hitung baris") ok = !col || !!norm(C[i]);
      else if (how === "Hitung nilai unik") v = norm(C[i]);
      else {
        x = parseNum(C[i]);
        if (x === null) { if (forHead && norm(C[i])) agg.skipped++; continue; }
      }
      if (lst && forHead && v) {
        let t = lst.get(v);
        if (!t) { t = { label: String(C[i]).trim(), count: 0 }; lst.set(v, t); }
        t.count++;
      }
      const add = (t) => {
        if (how === "Hitung baris") { if (ok) t.count++; }
        else if (how === "Hitung nilai unik") { if (v) t.set.add(v); }
        else { t.sum += x; t.cnt++; }
      };
      if (forHead) add(local);
      if (forMon) add(mon[d.mo]);
      if (cats && forHead) {
        const lab = String(K[i] == null ? "" : K[i]).trim() || "(kosong)", kk = norm(lab);
        let t = cats.get(kk);
        if (!t) { t = Object.assign(mk(), { label: lab }); cats.set(kk, t); }
        add(t);
      }
    }
    agg.sum += local.sum; agg.cnt += local.cnt; agg.count += local.count;
    if (pooled) local.set.forEach((x) => agg.set.add(x)); else agg.perSrc += local.set.size;
  }
  let value, rows;
  if (how === "Jumlah") { value = agg.sum; rows = agg.cnt; }
  else if (how === "Rata-rata") { value = agg.cnt ? agg.sum / agg.cnt : null; rows = agg.cnt; }
  else if (how === "Hitung baris") { value = agg.count; rows = agg.count; }
  else { value = pooled ? agg.set.size : agg.perSrc; rows = value; }
  const pv = (t) => how === "Jumlah" ? t.sum : how === "Rata-rata" ? (t.cnt ? t.sum / t.cnt : null) : how === "Hitung baris" ? t.count : t.set.size;
  const out = { value, rows, skipped: agg.skipped, baddate: agg.baddate, nodate: agg.nodate };
  if (mon) out.series = { type: "bulan", labels: ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"], values: mon.map(pv) };
  if (cats) {
    const arr = [...cats.values()].map((t) => ({ label: t.label, v: pv(t) })).filter((t) => t.v != null).sort((p, q) => q.v - p.v);
    out.series = { type: "kat", labels: arr.slice(0, 8).map((t) => t.label), values: arr.slice(0, 8).map((t) => t.v), more: Math.max(0, arr.length - 8) };
  }
  if (lst) {
    const arr = [...lst.values()].sort((p, q) => q.count - p.count || p.label.localeCompare(q.label));
    out.series = { type: "daftar", labels: arr.slice(0, 10).map((t) => t.label), values: arr.slice(0, 10).map((t) => t.count), more: Math.max(0, arr.length - 10) };
  }
  return out;
}

async function computeKpis(env, body, a) {
  let list;
  if (a && a.enforced) {
    const row = await readState(env);
    list = row ? specsFromState(JSON.parse(row.value), a) : [];
  } else list = Array.isArray(body.specs) ? body.specs : [];
  const specs = list.slice(0, 100);
  const results = {};
  for (const sp of specs) {
    try { results[sp.key] = await computeSpec(env, sp, body.period); }
    catch (e) { results[sp.key] = { err: e instanceof ApiError ? e.message : "Gagal menghitung: " + (e && e.message ? e.message : "kesalahan tidak diketahui") }; }
  }
  return { ok: true, results, at: new Date().toISOString() };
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

// ---------- Login (Cloudflare Access) dan hak akses ----------
const ROLES = ["super_admin", "admin", "dept_manager", "supervisor", "staff", "viewer"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
let jwks = { t: 0, keys: null };
const b64urlToBytes = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const teamDomain = (env) => String(env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");

async function getJwks(env) {
  const now = Date.now();
  if (jwks.keys && now - jwks.t < 3600000) return jwks.keys;
  const r = await fetch("https://" + teamDomain(env) + "/cdn-cgi/access/certs");
  if (!r.ok) throw new ApiError(500, "Tidak bisa mengambil kunci Cloudflare Access. Periksa ACCESS_TEAM_DOMAIN.");
  const j = await r.json();
  jwks = { t: now, keys: j.keys || [] };
  return jwks.keys;
}
async function verifyAccess(req, env) {
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch (e) { return null; }
  const jwk = (await getJwks(env)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (payload.iss !== "https://" + teamDomain(env)) return null;
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload.email ? String(payload.email).toLowerCase() : null;
}

async function logAct(env, a, action, detail) {
  if (!env.DB) return;
  await env.DB.prepare("INSERT INTO activity_log (at, email, action, detail) VALUES (?1, ?2, ?3, ?4)")
    .bind(new Date().toISOString(), a.email || "(login belum aktif)", action, String(detail || "").slice(0, 300)).run().catch(() => {});
  await env.DB.prepare("DELETE FROM activity_log WHERE id <= (SELECT MAX(id) FROM activity_log) - 2000").run().catch(() => {});
}

async function authenticate(req, env) {
  if (!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD))
    return { enforced: false, email: null, name: "Login belum aktif", role: "super_admin", access: {} };
  const email = await verifyAccess(req, env);
  if (!email) throw new ApiError(401, "Belum masuk. Buka kembali alamat ICMS untuk login.", "login");
  needDB(env);
  const supers = String(env.SUPER_ADMIN_EMAILS || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  const now = new Date().toISOString();
  const q = (e) => { throw new ApiError(500, "Tabel pengguna belum dibuat. Jalankan ulang isi schema.sql di Console D1."); };
  let u = await env.DB.prepare("SELECT email, name, role, access, active, last_login FROM users WHERE email = ?1").bind(email).first().catch(q);
  if (supers.includes(email)) {
    if (!u) {
      await env.DB.prepare("INSERT INTO users (email, name, role, access, active, created_at, updated_at) VALUES (?1, ?1, 'super_admin', '{}', 1, ?2, ?2)").bind(email, now).run().catch(q);
    } else if (u.role !== "super_admin" || !u.active) {
      await env.DB.prepare("UPDATE users SET role = 'super_admin', active = 1, updated_at = ?2 WHERE email = ?1").bind(email, now).run().catch(q);
    }
    u = await env.DB.prepare("SELECT email, name, role, access, active, last_login FROM users WHERE email = ?1").bind(email).first().catch(q);
  }
  if (!u) throw new ApiError(403, "Akun " + email + " belum didaftarkan di ICMS. Hubungi Super Admin.", "not_registered");
  if (!u.active) throw new ApiError(403, "Akun " + email + " dinonaktifkan. Hubungi Super Admin.", "disabled");
  const a = { enforced: true, email, name: u.name || email, role: u.role, access: JSON.parse(u.access || "{}") };
  if (!u.last_login || Date.now() - Date.parse(u.last_login) > 6 * 3600 * 1000) {
    await env.DB.prepare("UPDATE users SET last_login = ?2 WHERE email = ?1").bind(email, now).run().catch(() => {});
    await logAct(env, a, "Masuk", "");
  }
  return a;
}

const isSuper = (a) => !a.enforced || a.role === "super_admin";
const canWrite = (a) => !a.enforced || a.role === "super_admin" || a.role === "admin";
const deptAllowed = (a, k) => isSuper(a) || !!(a.access && a.access[k]);
const deptOfKey = (key) => String(key).split("|")[0];

function filterState(st, a) {
  if (!st || isSuper(a)) return st;
  const out = { v: st.v || 1, mig: st.mig, conns: [], kcfg: {}, mcfg: {}, xd: {}, xm: {} };
  out.conns = (st.conns || []).filter((c) => deptAllowed(a, c.dept));
  for (const k in st.kcfg || {}) if (deptAllowed(a, deptOfKey(k))) out.kcfg[k] = st.kcfg[k];
  for (const k in st.mcfg || {}) if (deptAllowed(a, deptOfKey(k))) out.mcfg[k] = st.mcfg[k];
  for (const k in st.xd || {}) if (deptAllowed(a, k)) out.xd[k] = st.xd[k];
  for (const k in st.xm || {}) if (deptAllowed(a, k)) out.xm[k] = st.xm[k];
  return out;
}
function mergeState(ex, sub, a) {
  ex = ex || { conns: [], kcfg: {}, mcfg: {}, xd: {}, xm: {} };
  const pd = (k) => deptAllowed(a, k);
  const out = { v: 1, mig: Math.max(ex.mig || 0, sub.mig || 0), conns: [], kcfg: {}, mcfg: {}, xd: Object.assign({}, ex.xd || {}), xm: {} };
  out.conns = (ex.conns || []).filter((c) => !pd(c.dept)).concat((sub.conns || []).filter((c) => pd(c.dept)));
  for (const k in ex.kcfg || {}) if (!pd(deptOfKey(k))) out.kcfg[k] = ex.kcfg[k];
  for (const k in sub.kcfg || {}) if (pd(deptOfKey(k))) out.kcfg[k] = sub.kcfg[k];
  for (const k in ex.mcfg || {}) if (!pd(deptOfKey(k))) out.mcfg[k] = ex.mcfg[k];
  for (const k in sub.mcfg || {}) if (pd(deptOfKey(k))) out.mcfg[k] = sub.mcfg[k];
  for (const k in ex.xm || {}) if (!pd(k)) out.xm[k] = ex.xm[k];
  for (const k in sub.xm || {}) if (pd(k)) out.xm[k] = sub.xm[k];
  return out;
}
function specsFromState(st, a) {
  const by = {};
  (st.conns || []).forEach((c) => { by[c.uid] = c; });
  const out = [];
  for (const key in st.kcfg || {}) {
    if (!deptAllowed(a, deptOfKey(key))) continue;
    const c = st.kcfg[key];
    out.push({ key, how: c.how, merge: c.merge, view: c.view, cat: c.cat,
      srcs: (c.srcs || []).filter((x) => by[x.cu]).map((x) => ({ id: by[x.cu].id, tab: by[x.cu].tab, col: x.col, fc: x.fc, fv: x.fv, dc: x.dc })) });
  }
  return out;
}

function cleanAccess(x) {
  const out = {};
  if (!x || typeof x !== "object") return out;
  for (const k of Object.keys(x).slice(0, 60)) {
    if (!/^[a-z0-9-]{1,40}$/.test(k)) continue;
    const v = x[k];
    if (v === "*") out[k] = "*";
    else if (Array.isArray(v)) out[k] = v.slice(0, 100).map((n) => String(n).slice(0, 80));
  }
  return out;
}
async function listUsers(env) {
  needDB(env);
  const r = await env.DB.prepare("SELECT email, name, role, access, active, last_login FROM users ORDER BY email").all()
    .catch(() => { throw new ApiError(500, "Tabel pengguna belum dibuat. Jalankan ulang isi schema.sql di Console D1."); });
  return (r.results || []).map((u) => ({ email: u.email, name: u.name, role: u.role, access: JSON.parse(u.access || "{}"), active: !!u.active, last_login: u.last_login }));
}
async function putUser(env, a, body) {
  needDB(env);
  const email = String(body.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new ApiError(400, "Email tidak valid.");
  if (!ROLES.includes(body.role)) throw new ApiError(400, "Peran tidak valid.");
  if (email === a.email && (body.role !== "super_admin" || body.active === false))
    throw new ApiError(400, "Anda tidak dapat menurunkan peran atau menonaktifkan akun Anda sendiri.");
  const name = String(body.name || "").trim().slice(0, 80) || email;
  const access = JSON.stringify(cleanAccess(body.access));
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO users (email, name, role, access, active, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6) ON CONFLICT(email) DO UPDATE SET name = ?2, role = ?3, access = ?4, active = ?5, updated_at = ?6")
    .bind(email, name, body.role, access, body.active === false ? 0 : 1, now).run();
  await logAct(env, a, "Ubah pengguna", email + " (" + body.role + ")");
  return { ok: true };
}
async function removeUser(env, a, email) {
  needDB(env);
  email = String(email || "").trim().toLowerCase();
  if (email === a.email) throw new ApiError(400, "Anda tidak dapat menghapus akun Anda sendiri.");
  await env.DB.prepare("DELETE FROM users WHERE email = ?1").bind(email).run();
  await logAct(env, a, "Hapus pengguna", email);
  return { ok: true };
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
      "Access-Control-Allow-Methods": "POST, GET, PUT, DELETE, OPTIONS",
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
        return send({ ok: true, configured: !!(env.GOOGLE_SERVICE_ACCOUNT_EMAIL && env.GOOGLE_PRIVATE_KEY), login: !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) });
      const a = await authenticate(req, env);
      const needOrigin = () => { if (!allowed) throw new ApiError(403, "Asal permintaan tidak diizinkan."); };
      const needGoogle = () => {
        if (!env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !env.GOOGLE_PRIVATE_KEY)
          throw new ApiError(500, "Secret GOOGLE_SERVICE_ACCOUNT_EMAIL atau GOOGLE_PRIVATE_KEY belum diisi di Cloudflare.");
      };
      if (url.pathname === "/api/me")
        return send({ ok: true, enforced: a.enforced, email: a.email, name: a.name, role: a.role, access: a.access, canWrite: canWrite(a), isSuper: isSuper(a) });
      if (url.pathname === "/api/sheets/test" && req.method === "POST") {
        needGoogle(); needOrigin();
        if (!canWrite(a)) throw new ApiError(403, "Peran Anda tidak dapat menguji koneksi.");
        const body = await req.json().catch(() => ({}));
        return send(await testConnection(env, body));
      }
      if (url.pathname === "/api/kpi/compute" && req.method === "POST") {
        needGoogle(); needOrigin();
        const raw = await req.text();
        if (raw.length > 400000) throw new ApiError(413, "Permintaan terlalu besar.");
        let body;
        try { body = JSON.parse(raw); } catch (e) { throw new ApiError(400, "Format data tidak valid."); }
        return send(await computeKpis(env, body || {}, a));
      }
      if (url.pathname === "/api/state" && req.method === "GET") {
        const row = await readState(env);
        return send({ ok: true, state: row ? filterState(JSON.parse(row.value), a) : null, updated_at: row ? row.updated_at : null });
      }
      if (url.pathname === "/api/state" && req.method === "PUT") {
        needOrigin();
        return send(await saveState(env, req, a));
      }
      if (url.pathname === "/api/users") {
        if (!isSuper(a)) throw new ApiError(403, "Hanya Super Admin yang dapat mengelola pengguna.");
        if (req.method === "GET") return send({ ok: true, users: await listUsers(env), roles: ROLES });
        needOrigin();
        if (req.method === "PUT") return send(await putUser(env, a, await req.json().catch(() => ({}))));
        if (req.method === "DELETE") return send(await removeUser(env, a, url.searchParams.get("email")));
      }
      if (url.pathname === "/api/activity" && req.method === "GET") {
        if (!canWrite(a)) throw new ApiError(403, "Riwayat aktivitas hanya untuk Super Admin dan Admin.");
        needDB(env);
        const r = await env.DB.prepare("SELECT at, email, action, detail FROM activity_log ORDER BY id DESC LIMIT 200").all()
          .catch(() => { throw new ApiError(500, "Tabel aktivitas belum dibuat. Jalankan ulang isi schema.sql di Console D1."); });
        return send({ ok: true, rows: r.results || [] });
      }
      return send({ ok: false, message: "Rute tidak ditemukan." }, 404);
    } catch (e) {
      if (e instanceof ApiError) return send({ ok: false, message: e.message, code: e.code }, e.status);
      return send({ ok: false, message: "Kesalahan internal Worker." }, 500);
    }
  },
};
