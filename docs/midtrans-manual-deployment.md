# Deployment manual Midtrans SIPESA

Owner menjalankan semua langkah di bawah. Migrasi `20261216120000_midtrans_reconciliation_claim.sql` sudah dilaporkan berhasil dijalankan melalui Supabase SQL Editor. Jangan menjalankan ulang migrasi atau `supabase db push` karena riwayat migrasi lama remote belum selaras dengan file lokal.

## 1. Verifikasi database tanpa perubahan

Jalankan isi `docs/verify-midtrans-reconciliation.sql` di SQL Editor. Baris pertama harus menghasilkan `true` untuk fungsi, `SECURITY DEFINER`, indeks yang valid dan siap, serta hak `service_role`; dan `false` untuk hak `PUBLIC`, `anon`, serta `authenticated`. Kueri ini tidak memanggil fungsi klaim sehingga tidak mengubah lease order.

## 2. Konfigurasi sebelum deploy

Biarkan pengaturan pembayaran di superadmin pada **manual**. Di Supabase Edge Functions Secrets, biarkan `MIDTRANS_CHECKOUT_ENABLED=false`, `MIDTRANS_PRODUCTION_PUBLIC_CHECKOUT_ENABLED=false`, dan `MIDTRANS_IS_PRODUCTION=false`. Pengaturan ini menutup checkout baru meskipun frontend atau backend baru sudah terpasang. Lihat tabel seluruh secret di `midtrans-production-readiness.md`. Jangan masukkan Server Key atau Signature Secret Key ke variabel `VITE_`.

## 3. Deploy Edge Functions

Jalankan dari root repository setelah `supabase login` jika CLI belum masuk. Kedua fungsi memiliki `verify_jwt=false` pada `supabase/config.toml`; fungsi `server` memeriksa sesi SIPESA pada rute pengguna, sedangkan webhook memverifikasi signature Midtrans. Karena itu pertahankan `--no-verify-jwt` pada **kedua** perintah.

```powershell
supabase functions deploy midtrans-webhook --project-ref gwokwhznesggqoqrzaet --no-verify-jwt
supabase functions deploy server --project-ref gwokwhznesggqoqrzaet --no-verify-jwt
```

Jangan memakai `--prune`. Jangan menjalankan `supabase db push`. Setelah deploy, pastikan kedua fungsi aktif dan konfigurasi JWT pada keduanya tetap disabled. URL webhook production untuk Payment Notification URL dashboard Midtrans adalah `https://gwokwhznesggqoqrzaet.supabase.co/functions/v1/midtrans-webhook`. SIPESA juga mengirim `X-Override-Notification` per transaksi.

## 4. Build dan deploy frontend

Frontend adalah React/Vite. Platform hosting production tidak dinyatakan pada konfigurasi repository, jadi gunakan mekanisme rilis hosting SIPESA yang sudah dipakai Owner. Set variabel build pada hosting:

```env
VITE_API_BASE_URL=https://gwokwhznesggqoqrzaet.supabase.co/functions/v1/server
VITE_SUPABASE_URL=https://gwokwhznesggqoqrzaet.supabase.co
VITE_SUPABASE_ANON_KEY=<publishable/anon key dari proyek Supabase yang sama>
VITE_MIDTRANS_CLIENT_KEY=<Client Key Midtrans Production atau Sandbox sesuai MIDTRANS_IS_PRODUCTION>
```

Jalankan build dari commit yang sama dengan Edge Functions, lalu unggah direktori `dist/` atau gunakan pipeline hosting yang membangunnya dari commit tersebut:

```powershell
npm ci
npm run build
```

Pastikan domain `https://sipesa.mckuadrat.com/` masih menyajikan SPA. Snap Pop Up menggunakan Snap.js sesuai environment; callback GoPay di perangkat mobile dapat kembali lewat `/?midtrans_return=1` ke Billing (`#/billing`). Parameter redirect tidak menjadi bukti pembayaran; saldo diperbarui setelah webhook atau Get Status tervalidasi. Countdown pembayaran hanya muncul jika Midtrans mengirim `expiry_time` untuk metode yang dipilih. Masa sesi Snap dapat berbeda dan tidak digunakan sebagai asumsi batas pembayaran.

## 5. Pemeriksaan setelah rilis tanpa transaksi nyata

1. Konfirmasi mode superadmin tetap **manual** dan top-up manual tetap dapat dibuka.
2. Konfirmasi pengguna umum tidak dapat membuat checkout Midtrans. Flag backend `MIDTRANS_CHECKOUT_ENABLED=false` tetap menjadi pengaman utama.
3. Periksa login, Billing/riwayat, dashboard, dan fitur utama lain pada rilis frontend.
4. Periksa log Edge Functions untuk error startup atau konfigurasi. Jangan panggil endpoint rekonsiliasi terjadwal selama belum ada kebutuhan uji.

Konfigurasi Supabase Cron untuk rekonsiliasi ada pada `midtrans-production-readiness.md`. Aktifkan scheduler hanya setelah secret cron tersimpan aman di Vault dan Owner siap menguji Production. Membuat jadwal bukan bagian dari deployment kode ini.
