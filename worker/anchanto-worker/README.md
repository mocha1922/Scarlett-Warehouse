# Scarlett Warehouse × Anchanto — Standalone Playwright RPA Worker

Worker terpisah ini menjalankan browser automation berbasis **Playwright (Chromium)** di luar Vercel Functions untuk mengambil data stok aktual dari akun **Anchanto OMS / WMS** dan mengirimkannya secara terenkripsi & terkompresi (batch gzip) ke backend Scarlett Warehouse Inventory.

## Keamanan & Kepatuhan

- **Tidak pernah menyimpan password di file lokal:** kredensial diambil langsung dari backend Scarlett Warehouse melalui channel terautentikasi *service-to-service* (`ANCHANTO_WORKER_TOKEN`) dan hanya berada di memori saat eksekusi login.
- **Tidak pernah mem-bypass CAPTCHA / OTP / MFA:** bila Anchanto menampilkan tantangan keamanan (OTP, MFA, reCAPTCHA, Turnstile), worker **berhenti segera** dan melaporkan status `WAITING_INTERVENTION` ke dashboard Super Admin.
- **Mode Resmi Interactive Login (`npm run interactive-login`):** Super Admin dapat login secara manual di jendela browser Playwright yang terlihat, menyelesaikan OTP/MFA/CAPTCHA secara sah, lalu session terverifikasi (`storageState`) langsung dienkripsi AES-256-GCM dan disimpan di database Scarlett Warehouse untuk sinkronisasi otomatis berikutnya selama session masih berlaku.
- **Tidak mengubah stok Scarlett Warehouse:** data yang diambil disimpan terpisah sebagai snapshot di tabel `anchanto_snapshots` dan `anchanto_snapshot_items`.

## Cara Menjalankan (Docker / VPS / Railway / Render / PC Gudang)

1. Login sebagai **Super Admin** di Scarlett Warehouse → buka **Anchanto Comparison → Anchanto Connection**.
2. Simpan **Portal URL**, **Username/Email**, dan **Password** akun Anchanto.
3. Klik **Generate / Rotasi Worker Token** dan salin token (`ancw_...`).
4. Konfigurasi `.env` dari `.env.example` (atau environment variables di Railway / Render / VPS):

```bash
cp .env.example .env
# Isi SCARLETT_API_BASE_URL dan ANCHANTO_WORKER_TOKEN
```

### Jalankan Langsung dengan Node.js 20+
```bash
npm install
npx playwright install chromium
npm start
```

### Jalankan dengan Docker
```bash
docker build -t scarlett-anchanto-worker .
docker run --rm --env-file .env --name anchanto-worker scarlett-anchanto-worker
```

### Jika Anchanto Membutuhkan OTP / MFA / CAPTCHA (Interactive Login Resmi)
Jalankan di PC/laptop Super Admin (dengan layar GUI):
```bash
npm run interactive-login
```
Browser Chromium akan terbuka ke portal Anchanto. Selesaikan login + OTP/CAPTCHA secara manual hingga halaman Inventory terbuka, lalu worker akan otomatis menyimpan session terenkripsi ke backend Scarlett Warehouse.
