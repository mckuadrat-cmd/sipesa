# Kesiapan Midtrans Production SIPESA

Status dokumen: Owner melaporkan pembayaran Production telah diuji end to end. Penyempurnaan Snap Pop Up terbaru masih lokal dan belum di-deploy.

## Prasyarat migrasi pada proyek tertaut

Pemeriksaan 16 Desember 2026 menunjukkan riwayat migrasi remote hanya mencatat `20260223054911`; banyak file migrasi lokal lama tidak tercatat walaupun sebagian objeknya sudah ada di skema remote. **Jangan menjalankan `supabase db push` langsung:** CLI akan mencoba menerapkan ulang migrasi lama. Migrasi baru `20261216120000_midtrans_reconciliation_claim.sql` sudah diuji pada PostgreSQL lokal dan Owner melaporkan sudah menerapkannya secara terarah lewat SQL Editor. Jalankan kueri baca saja pada `docs/verify-midtrans-reconciliation.sql` untuk memastikan fungsi, indeks, dan izin eksekusi benar. Riwayat migrasi perlu direkonsiliasi dengan skema aktual sebelum kembali memakai alur `db push` otomatis. Jangan menandai migrasi lama sebagai sudah diterapkan tanpa pemeriksaan satu per satu.

## Alur yang disiapkan

1. Superadmin memilih mode Midtrans. `MIDTRANS_CHECKOUT_ENABLED` adalah sakelar global. Dalam Production, checkout hanya dapat digunakan UUID akun dalam `MIDTRANS_PRODUCTION_TEST_USER_IDS` sampai Owner mengaktifkan `MIDTRANS_PRODUCTION_PUBLIC_CHECKOUT_ENABLED`.
2. Backend membuat order baru dengan awalan `SIPESA-PRD-TX-` atau `SIPESA-SBX-TX-`, diikuti UUID v4. Panjang tepat 50 karakter sesuai batas Snap. Order historis `SIPESA-TX-` dan format Production lama 51 karakter tidak memenuhi syarat kredit otomatis pada alur baru.
3. Snap Pop Up memakai Client Key publik sesuai environment. Snap menerima `callbacks.finish`, `callbacks.error`, dan `gopay.callback_url` dari `MIDTRANS_RETURN_URL`. `X-Override-Notification` tetap dikirim ke webhook SIPESA. Callback GoPay mobile hanya membuka Billing; saldo tetap bergantung pada status Midtrans yang terverifikasi. Countdown hanya menggunakan `expiry_time` metode pembayaran yang dikembalikan Midtrans, bukan perkiraan masa sesi Snap.
4. Webhook memeriksa signature, lingkungan, order ID, nominal, dan status. Get Status API dapat memproses order tertunda melalui jalur yang sama. RPC `apply_billing_mutation` menjaga perubahan saldo dan ledger tetap atomik serta idempoten berdasarkan `(provider, external_reference)`.
5. Pengguna dapat meminta rekonsiliasi saat membuka Billing atau menyegarkan riwayat. Scheduler tepercaya dapat memanggil `POST /functions/v1/server/jobs/reconcile-midtrans` dengan header `x-sipesa-midtrans-reconcile-secret`. RPC `claim_midtrans_reconciliation` memilih order due secara atomik, memberi jeda 5 menit sebelum cek ulang, dan mengecualikan order lebih tua dari 14 hari. Maksimal 25 order per panggilan; order baru tidak terhambat oleh order lama yang terus pending.

## Supabase Edge Function Secrets untuk Owner

| Nama | Nilai yang harus disiapkan | Catatan |
| --- | --- | --- |
| `MIDTRANS_SERVER_KEY` | Server Key **Production** dengan izin API pembayaran | Jangan gunakan Client Key atau Server Key Sandbox. |
| `MIDTRANS_SIGNATURE_SECRET_KEY` | Signature Secret Key **Production** dari akun yang sama | Harus sesuai dengan signature notifikasi. |
| `MIDTRANS_IS_PRODUCTION` | `true` saat aktivasi Production | Saat ini `false`; jangan ubah sebelum pengujian dan persetujuan. |
| `MIDTRANS_WEBHOOK_URL` | `https://gwokwhznesggqoqrzaet.supabase.co/functions/v1/midtrans-webhook` | Harus sama dengan Payment Notification URL Production. |
| `MIDTRANS_RETURN_URL` | `https://sipesa.mckuadrat.com/?midtrans_return=1` | HTTPS, tanpa `#`; GoPay dapat menambah query `order_id` dan `result`. |
| `MIDTRANS_RECONCILE_SECRET` | Nilai acak panjang yang hanya diketahui pemanggil scheduler | Jangan taruh di `VITE_` atau frontend. |
| `MIDTRANS_CHECKOUT_ENABLED` | `false` selama transisi; `true` saat mulai uji terbatas | Nilai selain `true` menutup semua checkout. |
| `MIDTRANS_PRODUCTION_TEST_USER_IDS` | UUID Auth akun penguji, dipisah koma | Hanya berlaku untuk Production. Gunakan UUID, bukan email atau username. |
| `MIDTRANS_PRODUCTION_PUBLIC_CHECKOUT_ENABLED` | `false` selama uji terbatas; `true` hanya saat rilis umum | Nilai selain `true` menjaga Production khusus akun penguji. |

Secret tersebut berada di Supabase Edge Functions Secrets, bukan `.env.local` frontend. `SUPABASE_URL` dan `SUPABASE_SERVICE_ROLE_KEY` tetap diperlukan oleh Edge Functions sesuai konfigurasi Supabase yang sudah ada.

## Konfigurasi Midtrans Production

- Payment Notification URL: `https://gwokwhznesggqoqrzaet.supabase.co/functions/v1/midtrans-webhook`.
- Snap Preference: arahkan Finish, Unfinish, dan Error URL default ke SIPESA jika akun hanya memakai SIPESA. Untuk akun yang dibagi aplikasi, setiap aplikasi harus mengirim callback/redirect per transaksi. SIPESA sudah menyiapkannya.
- Periksa metode pembayaran Production yang aktif dan dukungan callback GoPay pada akun tersebut.
- Periksa Notification Log di dashboard Midtrans setelah uji pembayaran.

## Aktivasi bertahap

1. Tinjau perubahan lokal dan hasil tes. Backup konfigurasi serta catat tiga transaksi historis yang memerlukan pemeriksaan manual.
2. Verifikasi migrasi yang Owner sudah terapkan dengan SQL baca saja pada `docs/verify-midtrans-reconciliation.sql`. Pastikan fungsi klaim tersedia dan hak eksekusinya hanya untuk `service_role`. Deploy `midtrans-webhook`, `server`, dan frontend sambil membiarkan `MIDTRANS_CHECKOUT_ENABLED=false`, `MIDTRANS_PRODUCTION_PUBLIC_CHECKOUT_ENABLED=false`, serta `MIDTRANS_IS_PRODUCTION=false`. Ini menutup checkout baru; order Sandbox lama tidak otomatis diproses oleh alur baru.
3. Owner memasang Server Key, Signature Secret Key, URL kembali, webhook, UUID akun penguji, dan secret rekonsiliasi Production. Konfigurasikan scheduler tepercaya dari contoh di bawah. Pastikan dashboard Midtrans menggunakan URL notifikasi yang sama.
4. Owner mengubah `MIDTRANS_IS_PRODUCTION=true` dan memverifikasi panel superadmin menampilkan lingkungan production, sementara checkout masih tertutup.
5. Setelah seluruh pemeriksaan aman, Owner mengubah `MIDTRANS_CHECKOUT_ENABLED=true` dengan `MIDTRANS_PRODUCTION_PUBLIC_CHECKOUT_ENABLED=false`. Hanya akun penguji yang dapat membuat checkout. Lakukan satu uji pembayaran production terkendali dengan nominal kecil yang diizinkan. Cocokkan order, Notification Log, satu ledger top-up, dan kenaikan saldo yang tepat. Ulangi notifikasi untuk memastikan tidak ada kredit kedua.
6. Uji gagal dan kedaluwarsa dengan order uji yang sesuai. Periksa scheduler memulihkan status pending bila webhook tertunda. Setelah hasil cocok dan Owner menyetujui rilis umum, ubah `MIDTRANS_PRODUCTION_PUBLIC_CHECKOUT_ENABLED=true`.

### Scheduler Supabase Cron

Aktifkan `pg_cron` dan `pg_net`, lalu simpan URL proyek dan nilai yang sama dengan `MIDTRANS_RECONCILE_SECRET` di Supabase Vault. Contoh SQL berikut harus dijalankan Owner setelah secret Vault tersedia; nama Vault boleh disesuaikan:

```sql
select cron.schedule(
  'sipesa-midtrans-reconcile',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'sipesa_project_url') || '/functions/v1/server/jobs/reconcile-midtrans',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sipesa-midtrans-reconcile-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'sipesa_midtrans_reconcile_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
```

Pantau `cron.job_run_details` dan log fungsi `server`. Migrasi hanya menyiapkan RPC klaim; jadwal dibuat terpisah agar deployment kode tidak otomatis mengaktifkan pekerjaan Production.

## Audit historis baca saja, 16 Desember 2026

Tiga order berstatus `success` dari Agustus 2026 tidak memiliki `billing_ledger_id` dan tidak cocok dengan ledger ber-provider `midtrans`. Pemeriksaan ledger per organisasi menemukan:

- 20 Agustus, akhiran order `887-9628`: dua entri dengan token dan nominal sama dalam rentang dua hari, keduanya ber-provider kosong/legacy. Hubungannya dengan order tidak dapat dibuktikan hanya dari jumlah.
- 20 Agustus, akhiran `462-4898`: tidak ditemukan entri dengan token dan nominal sama.
- 26 Agustus, akhiran `049-9886`: dua entri dengan token dan nominal sama tetapi di luar rentang dua hari.

Jangan mengkredit atau mengubah ledger otomatis. Cocokkan ketiga order dengan histori transaksi dan notifikasi Midtrans, mutasi bank, aktivitas organisasi, dan saldo historis sebelum keputusan akuntansi manual.

## Batasan operasional

- Refund atau chargeback setelah kredit hanya dicatat sebagai kondisi yang perlu ditinjau; tidak ada pemotongan saldo otomatis.
- Webhook order SIPESA tidak dikenal dicatat dan merespons 404 agar Midtrans mengulang. Order aplikasi lain yang salah arah dicatat lalu diabaikan dengan 200.
- Get Status 404 untuk checkout Snap yang belum memilih metode pembayaran tetap dianggap pending.
- Rekonsiliasi tidak memproses order historis tanpa penanda lingkungan, order dari lingkungan lain, atau order pending yang lebih tua dari 14 hari. Order lama tersebut harus ditinjau manual.
- `fraud_status` untuk `capture` dan `settlement` harus `accept` jika atributnya ada; jika Midtrans tidak mengirim atribut tersebut, status berbayar tetap diterima setelah pemeriksaan lainnya lulus.
- Snap dapat mengirim `deny` atau `failure` untuk satu percobaan lalu berhasil pada percobaan berikutnya dengan Order ID yang sama. Order tetap pending dan tetap masuk rekonsiliasi; `cancel` dan `expire` menandai akhir pembayaran.
