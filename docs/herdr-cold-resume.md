# Herdr Windows: pemulihan sesi Hermes

## Penyebab dan perbaikan

Herdr Core 0.1.23 menyimpan record OSC 7577 dengan executable, profil, dan ID sesi. Record yang valid belum cukup: `resume_shell` hanya menerima PowerShell dengan argumen `-NoLogo`, `-NoProfile`, `-NoExit`, atau rangkaian `-NoExit -Command` bila string perintahnya persis `PROMPT_HOOK` bawaan. Konfigurasi lokal lama menambahkan `-Command` kustom untuk memindahkan CWD dari Temp dan membungkus launcher Hermes. Core menolak argumen itu saat restore, sehingga terminal yang dipertahankan kembali sebagai PowerShell. Ini direproduksi dengan isi konfigurasi produksi yang disalin ke core QA terpisah, tanpa menyentuh terminal produksi.

Bukti sumber upstream: https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/platform/windows_resume.rs (`resume_shell`) dan https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/resume/launch.rs (`prepare`, `Unsupported`).

Perbaikan aktif di `%APPDATA%/herdr-core/config.toml`: hapus override tersebut dan gunakan PowerShell bawaan, termasuk hook sinkronisasi CWD. Tidak ada perubahan binary, sesi, konfigurasi Hermes, atau Windows execution policy. `Ctrl+Shift+N` di layout Personal masih membuka Space di `F:/Projects` karena hotkey-nya memasukkan folder eksplisit. Untuk split/tab dari launcher yang melaporkan Temp, arahkan folder secara eksplisit bila dibutuhkan; override lama tidak dipasang kembali. Backup: the original local core configuration. Mengembalikan backup juga mengembalikan bug pemulihan.

## Bukti pengujian

- RED: dengan konfigurasi lama, dua Hermes di core terpisah punya record resume valid sebelum stop/start. Setelah start, keduanya jatuh ke PowerShell tanpa record. Tidak diperlukan reboot produksi untuk mereproduksi gejala.
- GREEN: tanpa override, dua sesi berbeda pada profil uji yang sama bertahan di alamat terminal masing-masing selama dua siklus stop/start. PID berubah; ID sesi, profil, dan CWD tetap benar. Shell kontrol tidak mulai Hermes. Setelah `/exit` eksplisit, sesi itu tidak diluncurkan lagi pada stop/start selanjutnya.
- Smoke produksi: shell disposable memakai hook bawaan dan CWD proyek yang diminta; PID/core produksi tidak berubah. Herdr Personal tetap di Space, tab, dan pane yang sama, tanpa error konfigurasi. Core QA dihentikan setelah tes.
- Nama: `Atlas - Heavy Tasks` tetap role roster. Atlas yang teramati sedang berupa PowerShell (tidak punya record AGY), tidak diberi status AGY hidup. Delegasi terpisah berlabel `AGY - Kanban Status`; PID, core name, parent, dan sesi tidak berubah. Workers menampilkan keduanya dan Peek terbuka sebagai overlay, bukan pane baru.
- Lulus 76 tes Node, 40 tes Python, dan `herdr-app check mods/workers`.

## Regresi multi-Space

Boot fisik dikonfirmasi pengguna berhasil pada Space pertama, tetapi Space lain kadang kembali ke PowerShell. Pada instalasi aktif, Hermes yang sudah idle dapat tidak memiliki record OSC 7577. Reproduksi `.qa/multi-space-resume.py`: dua Space bertahan tiga siklus, tetapi saat enam Space dibuka, satu Hermes tidak pernah menulis record awal. Scrollback terminal yang gagal berisi `?]7577;`: `patch_stdout()` milik prompt_toolkit dapat aktif sebelum `app.run()`, sehingga fallback ke stdout mengubah ESC menjadi `?`. Ini juga ditemukan di Space produksi dan worker.

Regresi deterministik `.qa/test-resume-raw-output.py` gagal dengan ESC yang berubah menjadi `?`; patch `docs/hermes-multi-space-resume.patch` pada `hermes_cli/cli_chat_turn_mixin.py` menggunakan output raw app sejak app tersedia (termasuk sebelum loop berjalan). Regresi lulus. Uji enam Space setelah patch lulus tiga siklus stop/start (18 pemulihan, masing-masing dengan record sesi baru yang valid); shell kontrol tetap PowerShell. Patch berada pada checkout Hermes yang dipakai launcher baru; proses Hermes lama tidak memuat ulang Python secara otomatis. Jangan mengklaim kesiapan boot dari status idle. Periksa setiap record dan identitas sesi sebelum menutup atau memulai kembali terminal; jangan mengganti record secara manual.

## Handoff boot fisik

A physical cold boot (type 0x0) mengonfirmasi enam proses lama tanpa record kembali menjadi PowerShell. Keenamnya telah dibuka kembali pada alamat terminal asli dengan `--resume` ID sesi masing-masing dan profil default. Preflight produksi setelah pemulihan: kedua Space menjalankan Hermes dengan CWD benar; 10/10 Hermes live mempunyai record resume aktif. Core, holder, Space dan terminal tidak diganti. Cold boot berikutnya diperlukan untuk konfirmasi akhir.

Pada penyalaan berikutnya, buka Herdr seperti biasa tanpa mengetik `hermes` dulu. Pastikan seluruh Space dan tab lama menampilkan sesi masing-masing. Jika muncul shell kosong, jangan mulai Hermes manual sebelum mencatat Space/tab, `hc server status`, `hc get` terminal itu, dan error terkait dari `core.log` / `holder.log`; jangan salin token atau transcript. Cek apakah drive proyek sudah siap sebelum menyimpulkan regresi baru.
