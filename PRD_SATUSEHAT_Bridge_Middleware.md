# Product Requirements Document (PRD)
## SATUSEHAT Bridge — Middleware Integrasi HL7 FHIR Open-Source

| | |
|---|---|
| **Status** | Draft v1.0 |
| **Tanggal** | 27 Juni 2026 |
| **Tipe Dokumen** | PRD Teknis (Open-Source Project) |
| **Target Pembaca** | Maintainer, kontributor, developer SIMRS yang akan adopsi |

> Catatan: "SATUSEHAT Bridge" dipakai sebagai nama kerja (codename) di dokumen ini. Ganti sesuai nama final repo/projek.

---

## 1. Latar Belakang & Problem Statement

Setiap rumah sakit di Indonesia yang ingin terhubung ke platform SATUSEHAT (Kemenkes) wajib mengirim data dalam format **HL7 FHIR**. Pada praktiknya:

- Mayoritas SIMRS lokal punya skema database sendiri-sendiri (kolom, penamaan, tipe data berbeda-beda antar vendor/RS).
- Tim IT RS sering tidak punya kapasitas untuk memahami spesifikasi FHIR yang kompleks (resource, profile, terminology binding, dll).
- Integrasi langsung ke API Kemenkes dari aplikasi utama RS berisiko: kalau koneksi ke Kemenkes lambat/down, performa SIMRS ikut terdampak.
- Setiap RS akhirnya membangun ulang logic converter sendiri → duplikasi kerja secara nasional.

**Problem statement:** Tidak ada lapisan abstraksi standar, open-source, dan *self-hosted* yang memisahkan SIMRS lokal dari kompleksitas SATUSEHAT — sehingga developer RS harus "reinvent the wheel" untuk hal yang sebenarnya generic.

## 2. Tujuan Produk (Goals)

1. Menyediakan **middleware stateless** yang menerima payload JSON apa adanya dari SIMRS lokal, tanpa developer RS perlu paham detail FHIR.
2. Memisahkan tanggung jawab *ingestion* (cepat, non-blocking) dari *transformation & delivery* (bisa retry, bisa gagal, butuh waktu).
3. Membuat mapping skema data **deklaratif** (via konfigurasi, bukan kode) supaya tahan terhadap perubahan skema SIMRS.
4. Tahan terhadap kondisi jaringan RS yang tidak stabil (fault-tolerant, retryable).
5. Patuh terhadap UU PDP soal data kesehatan & identitas pasien.
6. Mudah di-deploy oleh tim IT RS dengan kapasitas terbatas (`git clone` + `docker compose up -d`).

## 3. Non-Goals (Out of Scope)

- Bukan pengganti SIMRS — tidak menyimpan data medis jangka panjang sebagai source of truth.
- Tidak menyediakan UI rekam medis untuk dokter/perawat.
- Tidak menangani resource FHIR di luar yang didaftarkan RS (custom resource sangat niche bisa jadi fase belakangan).
- Tidak melakukan migrasi data historis otomatis (butuh tooling batch terpisah, di luar scope v1).

## 4. Target Pengguna & Persona

| Persona | Kebutuhan |
|---|---|
| **Developer SIMRS internal RS** | Cukup tahu cara "nembak" REST API; tidak mau pusing FHIR |
| **IT Admin RS** | Deploy mudah, monitoring status pengiriman data, retry manual kalau gagal |
| **Compliance Officer RS** | Jaminan PII termask & sesuai UU PDP |
| **Kontributor open-source** | Codebase jelas, modular, mudah ditambah resource type baru |

## 5. Lingkup Fungsional (berdasarkan Arsitektur)

### 5.1 Ingestion Layer (REST API, Stateless)

| ID | Requirement | Prioritas |
|---|---|---|
| ING-01 | Endpoint `POST /api/v1/ingest/{resource_type}` menerima JSON payload mentah | Must |
| ING-02 | Autentikasi via API Key per-RS (header `X-API-Key`) | Must |
| ING-03 | Tidak ada pemrosesan blocking — simpan ke staging DB + push ke queue, lalu return | Must |
| ING-04 | Response `202 Accepted` + `job_id` untuk tracking | Must |
| ING-05 | Endpoint `GET /api/v1/jobs/{job_id}` untuk cek status job | Should |
| ING-06 | Endpoint `GET /api/v1/jobs?status=FAILED&rs_id=...` untuk listing & filtering | Should |
| ING-07 | Rate limiting per API Key di level ingestion (proteksi diri sendiri dari payload banjir) | Could |

### 5.2 Persistence & Queueing Layer

| ID | Requirement | Prioritas |
|---|---|---|
| PER-01 | Tabel `incoming_payloads` (raw JSON, rs_id, resource_type, status, retry_count, error_message, fhir_resource_id, timestamps) | Must |
| PER-02 | Tabel `mapping_rules` (rs_id, resource_type, rules JSON, version, is_active) | Must |
| PER-03 | Queue berbasis Redis (BullMQ) sebagai broker job transformasi & pengiriman | Must |
| PER-04 | Retry otomatis dengan Exponential Backoff (1m → 5m → 15m → ... dengan max attempt) | Must |
| PER-05 | Dead-letter handling: job yang gagal terus-menerus dipindah ke status `FAILED` + bisa di-retry manual dari dashboard | Should |
| PER-06 | Mendukung PostgreSQL (prod) dan SQLite (dev/RS kecil) lewat abstraksi yang sama | Should |

### 5.3 Transformation Engine (Declarative Mapper)

| ID | Requirement | Prioritas |
|---|---|---|
| TRF-01 | Mapper mengevaluasi `source path` (JSONPath di data lokal) → `target path` (struktur FHIR) | Must |
| TRF-02 | Mendukung nilai konstan (`const:finished`) | Must |
| TRF-03 | Mendukung inline expression sederhana (kondisional, misal `==`, ternary) | Must |
| TRF-04 | Mapping rules disimpan & diubah via file konfigurasi JSON atau dashboard admin, tanpa redeploy kode | Must |
| TRF-05 | Validasi schema FHIR output sebelum dikirim ke Egress Layer (fail-fast, error jelas) | Should |
| TRF-06 | Versioning mapping rules (rollback ke versi sebelumnya kalau mapping baru error) | Could |
| TRF-07 | Library lookup/terminology binding (misal kode jenis kelamin, kode wilayah) sebagai helper function di expression | Should |

### 5.4 Egress Layer & Integration Gateway

| ID | Requirement | Prioritas |
|---|---|---|
| EGR-01 | OAuth2 client-credential flow ke SATUSEHAT, token di-cache di Redis sesuai TTL | Must |
| EGR-02 | Auto-refresh token sebelum expired | Must |
| EGR-03 | PII masking: pisahkan data identitas (NIK, nama) dari data medis sebelum dikirim, enkripsi-at-rest | Must |
| EGR-04 | Token Bucket rate limiter agar tidak kena `429 Too Many Requests` dari Kemenkes | Must |
| EGR-05 | Audit log setiap request keluar (timestamp, resource_type, rs_id, response code) — untuk kebutuhan compliance | Must |
| EGR-06 | Circuit breaker: kalau SATUSEHAT down beruntun, pause sementara pengiriman & beri notifikasi admin | Should |

### 5.5 Admin Dashboard (implisit dari kebutuhan operasional)

| ID | Requirement | Prioritas |
|---|---|---|
| ADM-01 | Login admin untuk instance (single-tenant — satu deployment = satu RS, tidak perlu isolasi multi-RS di level aplikasi) | Must |
| ADM-02 | Lihat daftar job & statusnya (PENDING/PROCESSING/SUCCESS/FAILED) | Must |
| ADM-03 | Retry manual untuk job FAILED | Must |
| ADM-04 | Editor/visual builder untuk mapping rules | Should |
| ADM-05 | Manajemen API Key (generate, revoke) | Must |
| ADM-06 | Dashboard ringkas: success rate, jumlah job per hari, error terbanyak | Should |

## 6. Non-Functional Requirements

| Kategori | Target |
|---|---|
| **Performance** | Response time `POST /ingest` < 200ms (p95), karena hanya write staging + push queue |
| **Reliability** | Tidak ada data loss saat network split — payload selalu tersimpan duluan di local staging DB sebelum proses lain |
| **Scalability** | Worker bisa di-scale horizontal (multiple instance consumer dari queue yang sama) |
| **Security** | TLS untuk semua komunikasi eksternal, API Key untuk ingestion, OAuth2 untuk egress, enkripsi-at-rest untuk PII |
| **Compliance** | Sesuai UU PDP — data identitas pasien tidak boleh tersimpan plaintext di staging DB lebih dari kebutuhan operasional |
| **Observability** | Structured logging (JSON logs), metrics dasar (job success/fail rate), siap diintegrasikan ke Prometheus/Grafana |
| **Portability** | Seluruh stack jalan dengan `docker compose up -d` tanpa dependency eksternal tambahan selain image |
| **Maintainability** | Penambahan resource FHIR baru tidak boleh butuh ubah core engine — cukup tambah mapping rule baru |

## 7. Tech Stack

| Layer | Pilihan Utama | Alternatif | Alasan |
|---|---|---|---|
| **Bahasa & Runtime** | ✅ **Node.js + TypeScript** (final) | — | Ekosistem JSON-native kuat (cocok buat mapper), kurva belajar landai buat kontributor RS |
| **Framework API** | ✅ **Fastify** (final) | — | Ringan, performant, cocok untuk API stateless dengan target throughput tinggi |
| **Queue/Broker** | Redis + BullMQ | RabbitMQ | BullMQ sudah cukup untuk skala per-RS, setup lebih simpel daripada RabbitMQ |
| **Database Staging** | PostgreSQL | SQLite | Postgres untuk RS besar/multi-instance; SQLite untuk instalasi kecil/dev |
| **ORM** | ✅ **Prisma atau Drizzle** (final, salah satu) | — | Prisma: DX & migration matang. Drizzle: query lebih ringan & granular. Tim pilih salah satu saat M1 dimulai — skema `incoming_payloads`/`mapping_rules` tidak terpengaruh signifikan oleh pilihan ini |
| **Validasi Schema** | Zod | Joi, AJV | Type-safe, gampang dipasangkan dengan TypeScript |
| **JSONPath/Mapping** | ✅ **JSONata** (final) | — | Expression engine matang, lebih powerful daripada custom sandboxed evaluator, banyak dipakai di ekosistem integrasi data |
| **OAuth2 Client** | `openid-client` atau implementasi manual client-credentials | — | Sesuai spesifikasi SATUSEHAT (Keycloak-based OAuth2) |
| **Admin Dashboard** | Next.js (React) + Tailwind | SvelteKit | Next.js paling banyak referensi & komunitas, gampang onboarding kontributor |
| **Containerization** | Docker + docker-compose | — | Sesuai requirement deployment one-command |
| **CI/CD** | GitHub Actions | GitLab CI | Standar untuk open-source di GitHub |
| **Testing** | Vitest/Jest + Supertest | — | Unit test mapper engine, integration test endpoint |
| **Monitoring (opsional)** | Pino (logging) + Prometheus/Grafana | Sentry (error tracking) | Self-hosted friendly, tidak wajib cloud dependency |
| **Dokumentasi API** | OpenAPI/Swagger | — | Supaya developer SIMRS lain gampang baca kontrak API |

### Komponen Docker Compose (sesuai blueprint)

```yaml
services:
  app:            # API Ingestion + Admin Dashboard (Node.js/TS)
  worker:         # Consumer queue — transformation + egress
  redis:          # Broker queue + cache OAuth token
  postgres:       # Staging DB & logging (atau sqlite volume untuk instalasi kecil)
```

## 8. Skema Data Inti (Ringkas)

**`incoming_payloads`**

| Kolom | Tipe | Keterangan |
|---|---|---|
| id | UUID (PK) | |
| job_id | UUID | dikembalikan ke caller saat 202 Accepted |
| rs_id | string | identitas RS pengirim |
| resource_type | string | encounter / patient / observation / dst |
| raw_payload | JSONB | data asli dari SIMRS |
| status | enum | PENDING / PROCESSING / SUCCESS / FAILED |
| retry_count | int | |
| error_message | text, nullable | |
| fhir_resource_id | string, nullable | ID dari respons SATUSEHAT setelah sukses |
| created_at / updated_at | timestamp | |

**`mapping_rules`**

| Kolom | Tipe | Keterangan |
|---|---|---|
| id | UUID (PK) | |
| rs_id | string | |
| resource_type | string | |
| rules | JSONB | source_path → target_path + expression |
| version | int | |
| is_active | boolean | |
| created_at / updated_at | timestamp | |

## 9. Kontrak API (Ringkas)

```
POST   /api/v1/ingest/{resource_type}      → 202 { job_id }
GET    /api/v1/jobs/{job_id}               → status job
GET    /api/v1/jobs?rs_id=&status=         → daftar job
POST   /api/v1/mapping-rules               → simpan rule baru
GET    /api/v1/mapping-rules/{rs_id}/{resource_type}
POST   /api/v1/jobs/{job_id}/retry         → retry manual
```

## 10. Roadmap / Milestone

| Fase | Fokus | Output |
|---|---|---|
| **M1 — MVP** | Ingestion API + Staging DB + Worker dasar + mapping via file JSON (Patient & Encounter) | Bisa terima data, transform, kirim manual ke SATUSEHAT sandbox |
| **M2 — Reliability** | Retry/backoff, dead-letter, audit log, rate limiter Token Bucket | Tahan gangguan jaringan & rate limit Kemenkes |
| **M3 — Admin Dashboard** | UI monitoring job, retry manual, manajemen API key | Tim IT RS bisa pantau tanpa akses DB langsung |
| **M4 — Mapping Builder** | UI visual untuk bikin mapping rule tanpa edit JSON manual | Non-developer RS bisa konfigurasi sendiri |
| **M5 — Compliance Hardening** | PII masking penuh, enkripsi-at-rest, audit UU PDP | Siap dipakai RS produksi |
| **M6 — Multi-resource & Community** | Tambah resource FHIR lain (Condition, Procedure, dll), dokumentasi kontribusi, rilis publik | Open-source release v1.0 |

## 11. Success Metrics

- **Adoption**: jumlah RS/instalasi yang menjalankan stack ini.
- **Reliability**: success rate pengiriman ke SATUSEHAT > 99% (di luar downtime Kemenkes).
- **Latency**: p95 response time `POST /ingest` < 200ms.
- **Zero-code config**: persentase perubahan skema SIMRS yang bisa diakomodasi tanpa ubah kode (target: 100% via mapping rules untuk kasus umum).
- **MTTR**: rata-rata waktu dari job FAILED terdeteksi sampai berhasil di-retry.

## 12. Risiko & Mitigasi

| Risiko | Dampak | Mitigasi |
|---|---|---|
| Perubahan spek SATUSEHAT (resource/profile baru) | Mapping rule lama jadi invalid | Versioning mapping rules + validasi schema sebelum kirim |
| Jaringan RS putus lama | Antrean menumpuk di staging DB | Staging DB lokal jadi source of truth sementara; storage harus cukup besar, monitoring disk usage |
| Ekspresi mapping disalahgunakan (code injection via expression evaluator) | Risiko keamanan | Sandbox expression evaluator, whitelist operator, tidak full `eval()` |
| Kebocoran data PII | Pelanggaran UU PDP | Enkripsi-at-rest, masking sebelum log, akses staging DB dibatasi |
| Token OAuth2 expired tidak terdeteksi | Egress gagal massal | Auto-refresh + alert kalau refresh gagal berkali-kali |

## 13. Keputusan Desain (Final — menggantikan Open Questions)

Tiga open question di draft sebelumnya sudah diputuskan tim:

| Keputusan | Pilihan Final |
|---|---|
| Arsitektur tenancy | **Single-tenant** — satu instance/deployment = satu RS. Isolasi antar-RS terjadi secara natural karena tiap RS jalankan stack-nya sendiri-sendiri, bukan diatasi di level aplikasi |
| Bahasa & Runtime | **Node.js + TypeScript** |
| Framework API | **Fastify** |
| ORM | **Prisma atau Drizzle** (dipilih salah satu saat M1 dimulai — skema tidak terpengaruh signifikan) |
| Expression Engine (Mapper) | **JSONata** — dipakai untuk source path & expression kondisional di Transformation Engine, menggantikan rencana custom sandboxed evaluator |

**Dampak ke bagian lain dokumen ini:**

- **ADM-01** (§5.5) disederhanakan — tidak ada lagi kebutuhan login multi-tenant per-RS.
- Kolom `rs_id` di `incoming_payloads` & `mapping_rules` (§8) tetap dipertahankan untuk keperluan logging/audit, meskipun secara arsitektur satu instance hanya melayani satu RS.
- Risiko "code injection via expression evaluator" (§12) tetap relevan — JSONata sudah sandboxed by design, tapi tetap perlu validasi syntax & whitelist function saat menyimpan mapping rule baru.
- Lihat `BACKLOG_User_Stories_SATUSEHAT_Bridge.md` untuk update story TRF & SEC yang mengikuti keputusan ini.

---

*Dokumen ini adalah draft awal berdasarkan blueprint arsitektur yang sudah disepakati. Silakan revisi bagian prioritas (Must/Should/Could) sesuai diskusi tim sebelum masuk sprint planning.*
