# SATUSEHAT Bridge

Open-source middleware for integrating SIMRS (Sistem Informasi Manajemen Rumah Sakit) with SATUSEHAT (Kemenkes) via HL7 FHIR.

Accepts raw JSON from any SIMRS, transforms it to FHIR via declarative JSONata mapping rules, and delivers to the SATUSEHAT API with OAuth2, rate limiting, PII masking, and circuit breaking.

## Architecture

```
SIMRS ──JSON──▶ Ingestion API ──▶ Staging DB + Redis Queue
                                      │
                                      ▼
                                   Worker
                                      │
                            JSONata Transform + FHIR Validate
                                      │
                                      ▼
                                  Egress Layer ──FHIR──▶ SATUSEHAT
                              (OAuth2, PII mask, rate limit,
                               audit log, circuit breaker)
```

**Stack:** Node.js + TypeScript, Fastify, BullMQ (Redis), Prisma (PostgreSQL), JSONata, Pino.

## Quick Start

```bash
# 1. Clone & install
git clone <repo-url> && cd OpenFHIR-Hub
npm install

# 2. Configure environment
cp .env.example .env
# Fill in: DATABASE_URL, REDIS_URL, INGEST_API_KEYS, SATUSEHAT_* creds

# 3. Generate Prisma client + run migration
npm run prisma:generate
npm run prisma:migrate

# 4. Seed sample mapping rule
npm run db:seed

# 5. Run with Docker (recommended)
docker compose up -d

# Or run locally (needs Redis + Postgres running)
npm run dev          # Ingestion API (port 3000)
npm run dev:worker   # Worker (separate terminal)
```

## API Reference

### Authentication
All endpoints require `X-API-Key` header (value from `INGEST_API_KEYS` env var).

### Ingestion

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/ingest/{resource_type}` | Submit raw SIMRS payload. Returns `202 { job_id }` |
| `GET` | `/api/v1/jobs/{job_id}` | Check job status |
| `GET` | `/api/v1/jobs?status=&rs_id=` | List/filter jobs |
| `POST` | `/api/v1/jobs/{job_id}/retry` | Manually retry a FAILED job |

### Mapping Rules

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/mapping-rules` | Create new mapping rule version |
| `GET` | `/api/v1/mapping-rules/{rs_id}/{resource_type}` | Get active mapping rule |

**Example — submit a patient payload:**
```bash
curl -X POST http://localhost:3000/api/v1/ingest/patient \
  -H "X-API-Key: your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"id":"p1","nama_depan":"Budi","nama_belakang":"Santoso","jenis_kelamin":"L","tanggal_lahir":"1990-05-15"}'
# → {"job_id":"...","status":"PENDING"}
```

## Mapping Rules (JSONata)

Mapping rules are JSONata expressions stored in the `mapping_rules` table. The SIMRS payload is the input context; the expression evaluates to a FHIR resource.

**Sample** (`seeds/patient-mapping.json`):
```jsonata
{
  'resourceType': 'Patient',
  'id': id,
  'name': [{ 'family': nama_belakang, 'given': [nama_depan] }],
  'gender': jenis_kelamin = 'L' ? 'male' : 'female',
  'birthDate': tanggal_lahir
}
```

## Environment Variables

See `.env.example` for the full list. Key variables:

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `INGEST_API_KEYS` | Comma-separated API keys for ingestion auth |
| `SATUSEHAT_AUTH_URL` | OAuth2 token endpoint |
| `SATUSEHAT_CLIENT_ID` / `SATUSEHAT_CLIENT_SECRET` | OAuth2 credentials |
| `SATUSEHAT_API_URL` | SATUSEHAT FHIR API base URL |
| `PII_ENCRYPTION_KEY` | 32-byte hex key for AES-256-GCM PII encryption |
| `EGRESS_RATE_LIMIT` | Token bucket capacity (default: 100) |

## Development

```bash
npm run dev          # Start API with hot reload (tsx watch)
npm run dev:worker   # Start worker with hot reload
npm run build        # Compile to dist/
npm test             # Run vitest
npx tsc --noEmit     # Type check only
```

## Project Structure

```
├── src/
│   ├── server.ts              # Fastify ingestion API
│   ├── worker.ts              # BullMQ consumer + JSONata transform
│   └── lib/
│       ├── db.ts              # Prisma client
│       ├── queue.ts           # Redis + BullMQ queue
│       ├── logger.ts          # Pino logger (PII redacted)
│       ├── egress.ts          # EGR-S1..S6: OAuth2, PII mask, rate limit, audit, circuit breaker
│       └── fhir-validate.ts   # TRF-S4: structural validation before egress
├── prisma/
│   ├── schema.prisma          # DB schema (incoming_payloads, mapping_rules, egress_audit_logs)
│   └── seed.ts                # Sample mapping rule seeder
├── seeds/                     # Sample mapping rules + test payloads
├── tests/                     # Vitest test suite
├── docker-compose.yml         # app + worker + redis + postgres
└── Dockerfile
```

## Milestone Status

| Milestone | Status | Stories |
|-----------|--------|---------|
| **M1 — MVP** | ✅ Done | ING-S1..S6, PER-S1..S3, TRF-S1..S4, DEV-S1, EGR-S1..S5 |
| M2 — Reliability | 🚧 Next | Dead-letter handling, PER-S4/S5 |
| M3 — Admin Dashboard | 📋 Planned | ADM-S1..S6 |
| M4 — Mapping Builder | 📋 Planned | TRF-S5/S6, visual editor |
| M5 — Compliance Hardening | 📋 Planned | SEC-S1..S4, EGR-S6 polish |
| M6 — Multi-resource & Community | 📋 Planned | More FHIR resources, docs |

## License

MIT
