# png-squeeze — Squeeze screenshots into the smallest PNG

[![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/alvenze/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/alvenze/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry untuk bounty make.fun: [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) (pot $100, deadline 29 Nov 2026 12:00 WIB).

Satu program Node 22 tanpa dependensi yang menulis ulang tiap screenshot
1280x720 RGBA menjadi PNG lossless sekecil mungkin: tiap piksel (termasuk
warna piksel yang sepenuhnya transparan) kembali persis sama, hanya
ukurannya yang menyusut.

## Cara kerja

1. **Decode** PNG input (stored, colour type 6) ke RGBA.
2. **Analisis** gambar: opaque? grey? paling banyak 256 warna? satu nilai
   transparan yang bisa dikunci tRNS?
3. **Screening semua bentuk persis** yang diterima checker: palette
   (urutan by count, luminance, dan first occurrence), grey (type 0),
   grey+alpha (type 4), RGB (type 2), RGBA (type 6), plus tRNS key,
   disilangkan dengan pilihan filter per baris (fixed 0/1/2/4, minsum,
   pairs). Pilihan termahal, brute force per baris yang ditimbang zlib
   level 4 dengan dictionary 32 KiB, dijalankan di fase kedua hanya
   untuk bentuk yang sedang memimpin. Pemenang dipilih berdasarkan
   ukuran zlib level 6.
4. **Deflate kustom, optimal parsing ala zopfli**: untuk tiap posisi
   dikumpulkan match pemecah rekor dari hash chain (jarak naik, panjang
   naik), lalu parse jalur-terpendek (shortest path) di bawah model
   biaya pecahan -log2 frekuensi: parse greedy memberi model awal,
   parse optimal global menyusul, blok dipilih dari beberapa ambang
   split yang dihargai persis per bit, dan tiap blok di-parse ulang di
   bawah model frekuensi lokalnya sendiri. Huffman dinamis per blok
   (panjang kode dibatasi 15 bit dan diverifikasi jumlah Kraft-nya).
   Hasilnya dibandingkan dengan zlib level 9 dan yang lebih kecil
   yang dipakai.

Deterministik: tanpa jam, tanpa random, tanpa baca environment sebagai
sumber variasi. Dua eksekusi menulis byte yang sama persis.

## Menjalankan

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Membaca `/input/<id>/image.png` (atau `$MAKEFUN_INPUT_DIR`) dan menulis
`/output/<id>/image.png` (atau `$MAKEFUN_OUTPUT_DIR`) untuk 8 instance
dalam satu run, di dalam batas 60 detik (sekitar 43 detik di mesin
lokal).

## Hasil lokal (practice set, kit scorer)

| instance | tema | scale | hasil | poin |
|----------|------|-------|-------|------|
| i001 | flat | 13.547 | 11.602 | 762 |
| i002 | rich | 55.063 | 48.790 | 743 |
| i003 | alpha | 107.892 | 93.889 | 753 |
| i004 | grey | 110.521 | 95.800 | 755 |
| i005 | flat | 18.669 | 15.686 | 773 |
| i006 | rich | 185.295 | 167.491 | 731 |
| i007 | alpha | 64.285 | 56.386 | 749 |
| i008 | grey | 26.807 | 23.650 | 745 |

Skor practice: **751.409** (baseline fixed-paeth 1.0.0: 420.399; skala
make.fun sendiri: 666.667). Semua 8 instance exact dan passed, dan dua
eksekusi penuh menulis byte yang identik.

## Batasan

- Hanya Node built-in (`node:zlib`, `node:fs`, `node:path`); tidak ada
  yang di-install sebelum program jalan, tanpa jaringan.
- Output selalu bit depth 8, tidak interlaced, colour type 0/2/3/4/6,
  dan hanya chunk IHDR, PLTE, tRNS, IDAT, IEND, sesuai checker.

## Lisensi

MIT — lihat `LICENSE`.
