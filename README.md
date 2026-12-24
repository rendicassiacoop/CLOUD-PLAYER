# ICMS: menyambungkan Google Sheets (langkah 1: Tes koneksi)

Isi paket ini:
- `worker/src/index.js` dan `worker/wrangler.toml`: backend (Cloudflare Worker) yang membaca Google Sheets, hanya baca.
- `pages/index.html`: tampilan ICMS (sudah memanggil Worker).

## A. Di Google (sekali saja)
1. Buka console.cloud.google.com, buat project (atau pakai yang ada).
2. Menu APIs & Services > Library > cari "Google Sheets API" > Enable.
3. Menu IAM & Admin > Service Accounts > Create service account (nama bebas, mis. icms-reader). Tidak perlu memberi role.
4. Buka akun layanan itu > tab Keys > Add key > Create new key > JSON. Satu file JSON terunduh. Simpan, jangan dikirim ke siapa pun dan jangan diunggah ke GitHub.
5. Buka file JSON itu, salin nilai `client_email`.
6. Buka Google Sheets Anda > Share > tempel `client_email` > akses **Viewer** > Send.

## B. Di Cloudflare: isi secret Worker
Buka Workers & Pages > pilih Worker > Settings > Variables and Secrets > Add, jenis **Secret**:
- `GOOGLE_SERVICE_ACCOUNT_EMAIL` = nilai `client_email`
- `GOOGLE_PRIVATE_KEY` = nilai `private_key` utuh (dari `-----BEGIN PRIVATE KEY-----` sampai `-----END PRIVATE KEY-----`). Boleh ditempel apa adanya, termasuk tulisan `\n`.

## C. Di GitHub
1. Taruh `worker/src/index.js` dan `worker/wrangler.toml` di repositori Worker Anda. Di `wrangler.toml`: samakan `name` dengan nama Worker Anda, dan isi `ALLOWED_ORIGIN` dengan alamat Pages (contoh `https://icms.pages.dev`).
   Jika Worker Anda sudah punya kode lain, jangan ditimpa; kirim kode itu ke saya dulu.
2. Ganti `index.html` di repositori Pages dengan `pages/index.html`.
3. Di `index.html`, cari baris `<meta name="icms-api" content="">` (dekat bagian atas) dan isi `content` dengan alamat Worker, contoh `content="https://icms-api.nama-anda.workers.dev"`.
4. Commit. Cloudflare memasang ulang otomatis.

## D. Uji
1. Buka `https://ALAMAT-WORKER/api/health`. Harus muncul `"configured":true` dan `"origin":true`.
2. Buka ICMS > Integrasi Google Sheets > tambah koneksi (Spreadsheet ID dan nama tab persis) > **Tes koneksi**.
3. Berhasil: status "Tersambung" dengan judul spreadsheet dan jumlah kolom. Gagal: pesan alasannya tampil di tabel.

## Keamanan
Sampai login ICMS dibuat (Phase 2), lindungi situs Pages dan Worker dengan Cloudflare Access (Zero Trust > Access > Applications), supaya hanya email karyawan yang bisa membukanya. Kalau tidak, siapa pun yang tahu alamatnya bisa memanggil Worker.
