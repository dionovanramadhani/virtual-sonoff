# virtual-sonoff

Simulator Sonoff (firmware Tasmota) berbasis Node.js untuk development `qbit-laundry-api`. Ini proses Node biasa, bukan virtual machine. Tidak perlu Sonoff, mesin cuci, atau wifi fisik.

Simulator terhubung ke broker MQTT seperti Sonoff asli, menerima perintah dari API, lalu membalas dengan topic yang sama. Yang berubah hanya state relay di memori.

## Daftar isi

- [Kebutuhan](#kebutuhan)
- [Instalasi](#instalasi)
- [Menjalankan](#menjalankan)
- [Opsi](#opsi)
- [Alur tes dengan API](#alur-tes-dengan-api)
- [Perintah interaktif](#perintah-interaktif)
- [IP dan MAC address](#ip-dan-mac-address)
- [Topic MQTT](#topic-mqtt)
- [HTTP](#http)
- [Yang tidak disimulasikan](#yang-tidak-disimulasikan)
- [Troubleshooting](#troubleshooting)

## Kebutuhan

- Node.js 18 atau lebih baru
- Broker MQTT yang bisa dijangkau (VerneMQ dari `docker-compose.yaml` API, atau broker lain)
- `qbit-laundry-api` yang berjalan dan terhubung ke broker yang sama
- Data mesin di tabel `machines` yang `machine_id`-nya sama dengan id simulator

## Instalasi

```bash
cd ~/project/qyubit/virtual-sonoff
npm install
```

## Menjalankan

Ambil nilai koneksi dari `.env` di `qbit-laundry-api`:

| Kebutuhan | Sumber di `.env` |
|---|---|
| URL broker (`-u`) | `MQTT_HOST_BACKEND` |
| Username (`-U`) | `MQTT_USERNAME` |
| Password (`-P`) | `DOCKER_VERNEMQ_USER_admin` |

```bash
node index.js -u mqtt://localhost:1883 -U admin -P rahasia -i 11064401
```

`-i` harus sama persis dengan `machines.machine_id` di database. Topic yang dipakai API adalah `cmnd/<machine_id>/...`.

Output saat berhasil:

```
virtual-sonoff on <hostname> -> mqtt://localhost:1883 (1 device)
[11064401] HTTP listening on :8080  (curl 'http://localhost:8080/cm?cmnd=Power%20Off')

Device identity (use these in the API database):
  machine_id=11064401  ip=192.168.1.10:8080  mac=AE:23:B9:4C:CA:F7

[11064401] connected to mqtt://localhost:1883
```

### Banyak mesin sekaligus

Satu proses bisa menjalankan banyak device. Tiga cara menentukan id, dan boleh digabung:

```bash
# 1. daftar manual
node index.js -u mqtt://localhost:1883 -U admin -P rahasia -i 1001,1002,1003

# 2. generate otomatis: sonoff-01 .. sonoff-40
node index.js -u mqtt://localhost:1883 -U admin -P rahasia -n 40

# 3. dari file (satu id per baris, '#' untuk komentar)
node index.js -u mqtt://localhost:1883 -U admin -P rahasia --id-file ids.txt
```

`-n 40 --prefix mesin` menghasilkan `mesin-01` sampai `mesin-40`. Id harus sama dengan `machines.machine_id` di database, jadi kalau id mesinmu berupa angka seperti `11064401`, pakai `--id-file` atau `-i`.

Tiap device mendapat koneksi MQTT sendiri, port HTTP sendiri (port dasar + urutan, jadi `-p 8080` memakai 8080 sampai 8119 untuk 40 device), dan MAC sendiri. Daftar `machine_id`, `ip` dan `mac` semua device dicetak saat start.

Kontrol massal dari terminal: `all off`, `all on 5`, `all status`. Satu device saja: `sonoff-07 off`.

Tanpa auth, hilangkan `-U` dan `-P`. Stop dengan `Ctrl+C` atau perintah `quit`. Saat berhenti, simulator mengirim `Offline` ke `tele/<id>/LWT`.

## Opsi

| Opsi | Env | Default | Keterangan |
|---|---|---|---|
| `-u, --url` | `MQTT_URL` | `mqtt://localhost:1883` | URL broker |
| `-U, --username` | `MQTT_USERNAME` | - | Username MQTT |
| `-P, --password` | `MQTT_PASSWORD` | - | Password MQTT |
| `-i, --id` | `DEVICE_IDS` | `sonoff-virtual-1` | Id device, pisah koma. Harus sama dengan `machines.machine_id`. Tidak boleh mengandung `/`, `+`, `#` atau spasi |
| `-n, --count` | `DEVICE_COUNT` | `0` | Generate n device bernama `<prefix>-01` .. `<prefix>-<n>`. Maksimal 1000 |
| `--prefix` | `DEVICE_PREFIX` | `sonoff` | Prefix untuk `--count` |
| `--id-file` | `DEVICE_IDS_FILE` | - | File berisi satu id per baris. Digabung dengan `-i` dan `--count` |
| `-p, --http-port` | `HTTP_PORT` | `8080` | Port HTTP device pertama. Device berikutnya port+1, +2, dst. `0` mematikan HTTP |
| `--ip` | `DEVICE_IP` | IPv4 LAN pertama laptop | IP yang dilaporkan sebagai IP device |
| `--time` | - | `iso` | Format `time` di `POWER_ON`/`POWER_OFF`: `iso` (UTC) atau `local` (`YYYY-MM-DDTHH:mm:ss`, waktu lokal) |
| `--no-interactive` | - | - | Matikan prompt stdin |
| `-h, --help` | - | - | Tampilkan bantuan |

Argumen CLI lebih utama daripada env.

## Alur tes dengan API

1. Jalankan broker dan API. Log API harus menampilkan `✅ Connected to MQTT broker`.
2. Jalankan simulator dengan `-i <machine_id>`. Topic `tele/<id>/LWT` menjadi `Online`, sehingga app melihat mesin online.
3. Isi `machines.ip` dengan nilai `ip` dari log simulator (lihat [IP dan MAC address](#ip-dan-mac-address)).
4. Turn on dari app atau `POST /machine/turn-on?stage=<stage_id>`. Simulator mencatat:
   ```
   <- cmnd/<id>/Backlog "GroupTopic none; PulseTime 160; Power On"
   relay ON via mqtt, auto-off in 60s
   ```
5. Turn off, ada tiga cara:
   - **Otomatis:** tunggu pulse habis. Simulator mengirim `stat/<id>/POWER_OFF`, lalu API menyelesaikan stage.
   - **Dari API atau app:** simulator menerima `Power Off`.
   - **Manual:** ketik `off` di terminal simulator, seperti menekan tombol fisik.
6. Tes mesin offline: ketik `offline`, lalu `online` untuk menyambung lagi.

PulseTime dari API dihitung `100 + menit * 60`. Contoh 1 menit menjadi `PulseTime 160`, yaitu auto-off setelah 60 detik.

## Perintah interaktif

Ketik di terminal simulator (hanya aktif di terminal interaktif). Dengan banyak device, awali dengan id, misalnya `1002 off`, atau `all` untuk semua device, misalnya `all off`. Perintah `status` tanpa target menampilkan semua device.

| Perintah | Fungsi |
|---|---|
| `on [menit]` | Nyalakan relay. Dengan `menit`, auto-off setelah durasi itu |
| `off` | Matikan relay |
| `toggle` | Balik state relay |
| `offline` | Kirim `Offline` lalu putus dari broker (simulasi listrik atau wifi mati) |
| `online` | Sambung lagi ke broker |
| `status` | Tampilkan power, koneksi MQTT, IP, MAC, PulseTime |
| `help` | Daftar perintah |
| `quit` | Keluar |

## IP dan MAC address

Ada tiga cara melihatnya:

1. **Log saat start:** blok `Device identity`.
2. **Terminal simulator:** perintah `status`.
3. **Query seperti Tasmota asli:**
   ```bash
   curl 'http://localhost:8080/cm?cmnd=Status%205'
   # {"StatusNET":{"Hostname":"11064401-virtual","IPAddress":"192.168.1.10","Mac":"AE:23:B9:4C:CA:F7"}}
   ```
   Atau publish `5` ke `cmnd/<id>/Status`, lalu baca `stat/<id>/RESULT`.

Asal nilainya:

- **IP:** IPv4 LAN pertama komputer ini. Ganti dengan `--ip 192.168.1.50` atau `DEVICE_IP`. Nilai ini hanya label yang dilaporkan, simulator tetap listen di semua interface.
- **MAC:** palsu tapi stabil, dihitung dari hash id device. Id yang sama selalu menghasilkan MAC yang sama. Tidak bisa diatur manual.
- **Port:** IP yang ditampilkan menyertakan port jika bukan 80.

Isi database dengan `ip` lengkap beserta port. API memakainya untuk `http://<ip>/cm?cmnd=Power%20Off`. Kolom `ip` wajib diisi. Model Sequelize mendeklarasikannya unik, tetapi database tidak punya constraint itu (hanya `machine_id` yang unik), jadi IP ganda tidak ditolak. Tidak ada kolom MAC.

```sql
UPDATE machines SET ip = '192.168.1.10:8080' WHERE machine_id = '11064401';
```

Dengan banyak device, port naik per device (8080, 8081, ...), sehingga `ip` tiap mesin berbeda.

## Topic MQTT

Simulator subscribe ke `cmnd/<id>/#`.

| Arah | Topic | Payload |
|---|---|---|
| masuk | `cmnd/<id>/Backlog` | `GroupTopic none; PulseTime 160; Power On`, `Power Off` |
| masuk | `cmnd/<id>/Power` | `On`, `Off`, `Toggle`, atau kosong (query) |
| masuk | `cmnd/<id>/PulseTime` | angka, atau kosong (query) |
| masuk | `cmnd/<id>/Status`, `State` | `Status 5` mengembalikan info jaringan |
| keluar | `tele/<id>/LWT` | `Online` / `Offline` (retained, juga last will) |
| keluar | `stat/<id>/POWER` | `ON` / `OFF` |
| keluar | `stat/<id>/RESULT` | `{"POWER":"ON"}` |
| keluar | `stat/<id>/POWER_ON` | `{"state":"ON","time":"..."}` |
| keluar | `stat/<id>/POWER_OFF` | `{"state":"OFF","time":"..."}` |

`POWER_ON` dan `POWER_OFF` meniru rule Tasmota yang dibaca `src/services/v2/mqtt.service.ts`. Topic ini dikirim setiap relay berubah, termasuk saat auto-off.

PulseTime mengikuti Tasmota:

| Nilai | Arti |
|---|---|
| `0` | Nonaktif |
| `1`..`111` | n × 0,1 detik |
| `112`..`64900` | (n − 100) detik |

Relay mati sendiri saat pulse habis. Menyalakan lagi atau mematikan manual membatalkan timer sebelumnya.

## HTTP

Endpoint `GET /cm?cmnd=...` meniru Tasmota. Dipakai fallback `safeTurnOffSonoff` di API.

```bash
curl 'http://localhost:8080/cm?cmnd=Power%20On'
curl 'http://localhost:8080/cm?cmnd=Power%20Off'
curl 'http://localhost:8080/cm?cmnd=Status%205'
```

Respons berupa JSON hasil perintah, misalnya `{"POWER":"ON"}`. Path selain `/cm` dijawab 404. Matikan dengan `-p 0`.

## Yang tidak disimulasikan

- Firmware Tasmota asli dan web UI-nya. Hanya command yang dipakai API yang didukung.
- Kegagalan lapangan: sinyal lemah, relay macet, latensi jaringan nyata. `offline` hanya meniru putusnya koneksi.
- Mesin cuci sungguhan. Relay hanya tercatat ON atau OFF di log.
- Penyimpanan state. Setelah restart, relay kembali `OFF` dan PulseTime `0`.

Sebelum produksi, tetap uji sekali dengan Sonoff fisik.

## Troubleshooting

| Gejala | Penyebab dan solusi |
|---|---|
| Simulator tidak menerima pesan dari API | `-i` tidak sama dengan `machines.machine_id`, atau API dan simulator memakai broker berbeda |
| `connection refused` atau `not authorized` | URL, username atau password salah. Cek `.env` API |
| `HTTP port ... EADDRINUSE` | Port bentrok. Pakai `-p 8090`, atau `-p 0` |
| Stage tidak selesai setelah `POWER_OFF` | Coba `--time local`. Format `time` di-parse oleh `SonOffTurnOff` di `callback.service.ts` |
| Fallback HTTP gagal | `machines.ip` tidak menunjuk ke simulator, atau lupa menyertakan port |
| Dua mesin memakai IP yang sama | Database tidak menolaknya, tetapi fallback HTTP akan mengenai device yang sama. Pakai port berbeda per device |
