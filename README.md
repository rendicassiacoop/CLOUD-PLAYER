# ICMS - Integrated Company Management System (PT. Cassia Coop)

Satu repositori, satu proyek Cloudflare. Isinya:

| Berkas | Fungsi |
|---|---|
| `public/index.html` | Tampilan ICMS |
| `src/index.js` | Backend (Cloudflare Worker) yang membaca Google Sheets, hanya baca |
| `wrangler.toml` | Pengaturan Cloudflare (sudah siap, tidak perlu diubah) |
| `package.json` | Daftar alat pemasangan |
| `public/_headers`, `public/robots.txt` | Pengaman tambahan dan penahan mesin pencari |
| `.gitignore`, `.dev.vars.example` | Mencegah kunci rahasia ikut terunggah |

Halaman dan API ada di satu alamat, jadi tidak ada alamat Worker yang perlu disalin dan tidak ada pengaturan CORS.

## 1. Unggah ke GitHub
1. Ekstrak file ZIP ini di komputer.
2. Buka repositori GitHub Anda > **Add file** > **Upload files**.
3. Seret **semua isi folder** (`public`, `src`, `wrangler.toml`, `package.json`, `.gitignore`, `.dev.vars.example`, `README.md`) ke halaman itu. File yang namanya diawali titik (`.gitignore`) kadang tersembunyi; aktifkan "tampilkan file tersembunyi" di komputer Anda.
4. Klik **Commit changes**.

## 2. Pasang di Cloudflare
1. Dashboard Cloudflare > **Workers & Pages** > **Create** > **Import a repository** (Workers).
2. Pilih repositori ini. Biarkan isian lain bawaan (Build command kosong, Deploy command `npx wrangler deploy`). Klik **Save and Deploy**.
3. Setelah selesai, Cloudflare memberi alamat seperti `https://icms.nama-anda.workers.dev`. Itu alamat ICMS Anda.

## 3. Isi kunci Google di Cloudflare
Buka proyek > **Settings** > **Variables and Secrets** > **Add**, jenis **Secret**:
- `GOOGLE_SERVICE_ACCOUNT_EMAIL` = nilai `client_email` dari file kunci JSON
- `GOOGLE_PRIVATE_KEY` = nilai `private_key` utuh (BEGIN sampai END)

Klik **Deploy** setelah menyimpan. (Cara membuat akun layanan dan kunci JSON ada di panduan Google yang saya berikan di chat.)

## 4. Bagikan spreadsheet
Di Google Sheets: **Share** > tempel `client_email` > akses **Viewer**.

## 5. Uji
1. Buka `https://ALAMAT-ANDA/api/health`. Harus tampil `"ok":true` dan `"configured":true`.
2. Buka `https://ALAMAT-ANDA/`, tekan Ctrl+F5.
3. Menu **Integrasi Google Sheets** > isi Spreadsheet ID dan nama tab > **Simpan koneksi** > **Tes koneksi**.

## Keamanan (penting)
Sebelum login ICMS dibuat, pasang **Cloudflare Access**: Zero Trust > Access > Applications > Add > Self-hosted, isi alamat ICMS, dan izinkan hanya email karyawan. Tanpa ini, siapa pun yang tahu alamatnya bisa membuka situs dan memanggil API.

Jangan pernah mengunggah file kunci JSON ke GitHub. `.gitignore` sudah menolak nama umumnya, tetapi tetap periksa sebelum commit.

## Mengubah tampilan di kemudian hari
Ganti `public/index.html` di GitHub (ikon pensil atau unggah ulang), lalu commit. Cloudflare memasang ulang otomatis dalam 1-2 menit. Tekan Ctrl+F5 untuk melihat versi baru.

## Jika sebelumnya sudah memakai proyek Pages dan Worker terpisah
Paket ini menggantikan keduanya. Setelah ICMS di alamat baru berjalan, proyek lama boleh dihapus.
