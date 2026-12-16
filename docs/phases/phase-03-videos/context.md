---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-15T23:23:51Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-16T00:08:28Z"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-15T23:24:02Z"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-15T23:24:02Z"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-15T23:24:02Z"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-12-15T23:24:02Z"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição avançada de metadados de vídeo, categorias, visibilidade (`public`/`unlisted`), fluxo rascunho → publicação no painel do canal, edição/página pública do canal (Fase 04), player frontend / contagem de visualizações (Fase 05), comentários/likes (Fase 06) e telas no `next-frontend/`.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — fora do escopo desta fase (somente backend, worker, infraestrutura Docker e artefatos de processo).

**Sequencing notes:** Depends on Fase 01 (configuração base, PostgreSQL, TypeORM) and Fase 02 (usuários, canais 1:1, JWT AuthGuard, `DomainExceptionFilter`, `ValidationPipe`, `ThrottlerGuard`, Swagger/OpenAPI).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | `@nestjs/bullmq@^11.x`, `bullmq@^5.x` |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Object Storage SDK, Bucket Layout & Signing | decided | A (AWS SDK v3 + single bucket `streamtube-videos` + dual `S3_ENDPOINT`/`S3_PUBLIC_ENDPOINT` + `WHEN_REQUIRED` checksums) | `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x` |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Cross-layer | Large Video Upload Strategy (up to 10GB) & Draft Pre-Registration | decided | A (Direct-to-Storage S3 Multipart Presigned Upload) | `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x` |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Background Video Processing Worker & Media Extraction | decided | A (Dedicated `video-worker` Compose container + `src/worker.main.ts` + native `ffprobe`/`ffmpeg` via `child_process.execFile`) | `@nestjs/bullmq@^11.x`, `bullmq@^5.x` (+ system `ffmpeg`) |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Cross-layer | Unique Video URL / Slug Generation | decided | A (11-char Base64url random `slug` + `UNIQUE` DB index + retry) | — (Node `crypto`) |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Cross-layer | Video Streaming and Download Delivery | decided | A (RFC 9110 Byte-Range `206` streaming with 2 MiB open-ended cap + attachment download + thumbnail delivery) | `@aws-sdk/client-s3@^3.x` |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Cross-layer | Video Lifecycle Status State Machine & Failure Recovery | decided | A (4-state ENUM `draft \| processing \| ready \| failed` + guarded transitions + exponential retries + `UnrecoverableError` + owner retry) | `bullmq@^5.x` |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-04 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02, phase-03-videos/TD-03 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-03, phase-03-videos/TD-07 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-01, phase-03-videos/TD-04, phase-03-videos/TD-07 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-02, phase-03-videos/TD-04 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-05 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-02, phase-03-videos/TD-06 |
| Download do vídeo pelo usuário | phase-03-videos/TD-06 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Option A (BullMQ + Redis) — Purpose-built for Node.js/NestJS background jobs, trivially reproducible in Docker Compose with `redis:7-alpine`, minimal boilerplate via `@nestjs/bullmq`, built-in retries, exponential backoff, stalled-job recovery, and concurrency control.

**Libraries:** `@nestjs/bullmq@^11.x`, `bullmq@^5.x`

### phase-03-videos/TD-02

**Recommendation:** Option A (AWS SDK v3 + single bucket with structured prefixes + dual endpoint config) — Preserves AWS S3 portability while avoiding MinIO Docker SigV4 `Host` mismatches (`S3_ENDPOINT` vs `S3_PUBLIC_ENDPOINT`) and SDK v3 flexible checksum header rejections (`requestChecksumCalculation: 'WHEN_REQUIRED'`, `responseChecksumValidation: 'WHEN_REQUIRED'`).

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-03

**Recommendation:** Option A (Direct-to-Storage S3 Multipart Presigned Upload) — Overcomes S3's 5 GiB single-PUT limit, supports up to 10 GiB (10,737,418,240 bytes) with zero media bytes passing through `nestjs-api`, and creates the `draft` database record at initiation.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-04

**Recommendation:** Option A (Dedicated `video-worker` Compose container + native `ffprobe`/`ffmpeg` via `child_process.execFile`) — Isolates CPU load in a standalone NestJS `ApplicationContext` (`src/worker.main.ts`) and feeds internal presigned MinIO URLs to `ffprobe`/`ffmpeg` so even 10GB videos are inspected and thumbnailed in O(1) disk/RAM.

**Libraries:** `@nestjs/bullmq@^11.x`, `bullmq@^5.x` (+ system `ffmpeg` binary)

### phase-03-videos/TD-05

**Recommendation:** Option A (11-char URL-safe cryptographically random `slug`) — Generated via `crypto.randomBytes(9).toString('base64url').slice(0, 11)` with `UNIQUE` DB index and collision retry, keeping watch/stream URLs compact, non-sequential, and immutable across title updates.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** Option A (RFC 9110 HTTP Byte-Range `206` proxy streaming + attachment download + thumbnail JPEG endpoint) — Serves `Range` requests with `Accept-Ranges: bytes` (2 MiB open-ended window cap), pipes streams directly from S3 `GetObjectCommand`, destroys upstream streams on `res.on('close')`, forces attachment filenames on `/download`, and enforces `status === 'ready'` publicly.

**Libraries:** `@aws-sdk/client-s3@^3.x`

### phase-03-videos/TD-07

**Recommendation:** Option A (4-state ENUM `draft | processing | ready | failed`) — Guards state transitions conditionally in DB, applies 3 BullMQ attempts with exponential backoff (`delay: 2000`), fails immediately via `UnrecoverableError` on malformed media, persists `processing_error`, and exposes owner retry (`POST /videos/:id/retry-processing`).

**Libraries:** `bullmq@^5.x`

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01 .. TD-04
- `@nestjs/config@^4.x` with `registerAs` namespaces (`src/config/*.config.ts`), Joi validation (`src/config/env.validation.ts`), `TypeOrmModule.forRootAsync` with `autoLoadEntities: true` and `synchronize: false`, and shared `data-source.ts`.

### phase-02-auth/TD-02, TD-06, TD-07, TD-08
- **JWT Guard & Identity (`JwtAuthGuard` + `@Public()` + `@CurrentUser()`):** Registered globally as `APP_GUARD`; `@CurrentUser()` extracts `JwtPayload { sub: string; email: string }`. Owner authorization maps `user.sub` → `Channel` via `ChannelsService`.
- **DTO Validation (`class-validator@^0.14.x`, `class-transformer@^0.5.x`):** Global `ValidationPipe` with `whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`.
- **Error Contract (`DomainException` + `DomainExceptionFilter` + `ValidationExceptionFilter`):** `{ statusCode, error, message }` envelope on every domain error and `VALIDATION_ERROR` on DTO failures.
- **Rate Limiting (`@nestjs/throttler@^6.x`):** Global `ThrottlerGuard` (`10 req/min` default); upload chunk-signing (`part-url`) and playback streaming routes must explicitly override throttle rules (`@Throttle(...)` / `@SkipThrottle()`) to avoid false 429s.
- **OpenAPI / Swagger (`technical-decisions-openapi-docs-nestjs.md`):** `@nestjs/swagger` plugin (`introspectComments: true`), `@ApiTags`, `@ApiBearerAuth`, `@ApiOperation`, `@ApiResponse` with `ApiErrorEnvelope`, validated by `swagger.e2e-spec.ts` and `openapi-export.integration-spec.ts`.

## Inherited Conventions

- Docker Compose service names (`db`, `mailpit`, `redis`, `minio`) for all container-to-container hostnames; never `localhost` inside containers.
- Strict container-only test/build/lint commands (`docker compose exec -T nestjs-api ...`), always running integration/e2e Jest suites with `--runInBand`.
- Repository / service layering: controllers handle HTTP concerns only; services enforce domain invariants and own transaction boundaries; TypeORM `IsNull()` required for `IS NULL` filters; `npx tsc --noEmit` + `npm run lint` (0 errors) required for completion.

## Inherited Deferred Capabilities

| Capability | Originating Phase | Status in Phase 03 | Notes |
|------------|-------------------|--------------------|-------|
| Telas de cadastro, login, confirmação de conta e recuperação de senha | Phase 02 | Out of scope (frontend deferred) | `next-frontend/` permanece fora do escopo da Fase 03 |

## Non-UI / Deferred Capabilities

- Interface web de upload e player de vídeo permanece fora do escopo da Fase 03 conforme especificação do desafio.

## Testing Requirements

- Unit tests (`*.spec.ts`): mock external collaborators (`StorageService`, BullMQ `Queue`, FFmpeg `execFile`, TypeORM repositories) for pure business rules, range parsing, slug format, and error paths.
- Integration tests (`*.integration-spec.ts`): exercise **real** PostgreSQL (migrations, constraints, cascading FK, `cleanAllTables`), **real** MinIO (multipart upload, presigned PUT, `HeadObject`, `GetObject` range, `PutObject`, `DeleteObject`), **real** Redis/BullMQ queue & **real** FFmpeg/ffprobe binary on generated MP4/corrupt fixtures — zero mocking of real Compose services.
- E2E tests (`test/videos.e2e-spec.ts`): exercise full HTTP upload → direct MinIO PUT → worker FFmpeg processing → ready status → `Range: bytes=...` `206` streaming → download → thumbnail retrieval → invalid transitions & ownership guards.
