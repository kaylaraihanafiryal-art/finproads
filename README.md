# Sector Seven Operations System

Aplikasi web lokal untuk pencatatan transaksi, rekonsiliasi pembayaran, inventory bahan baku, tracking waste, dan laporan operasional/keuangan otomatis.

## Cara menjalankan

```bash
node server.js
```

Lalu buka:

```text
http://127.0.0.1:3000
```

## Database

Database SQLite dibuat otomatis di:

```text
data/sectorseven.sqlite
```

Skema database dibuat saat server pertama kali berjalan. Tidak ada seed dan tidak ada data dummy. Semua angka dashboard akan bernilai kosong/nol sampai data asli dimasukkan melalui form aplikasi atau import CSV payment.

## Modul

- Dashboard real-time untuk status rekonsiliasi, kondisi inventory, payment feed, low stock, waste, dan produk terjual.
- Transaksi penjualan dengan potong stok otomatis berdasarkan resep produk.
- Integrasi payment event cash, QRIS CIMB, dan Midtrans.
- Rekonsiliasi sales vs pembayaran terkonfirmasi, termasuk daftar pembayaran belum terhubung.
- Inventory bahan baku, low stock threshold, dan riwayat mutasi stok masuk/keluar.
- Produk dan resep bahan baku per produk.
- Tracking waste bahan baku dengan estimasi biaya.
- Laporan keuangan dan operasional otomatis.

## Format import payment CSV

Kolom yang dikenali:

```text
invoice_no,method,provider_ref,amount,status,paid_at
```

Alias dari payment gateway juga dikenali, misalnya `transaction_id`, `gross_amount`, `transaction_status`, dan `transaction_time`.
