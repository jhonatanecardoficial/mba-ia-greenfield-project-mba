# StreamTube — Plataforma de Compartilhamento de Vídeos

Projeto da disciplina **Desenvolvimento de Aplicações de IA** do MBA de Engenharia de Software com IA da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

## Professor

<a href="https://github.com/argentinaluiz">
    <img src="https://avatars.githubusercontent.com/u/4926329?v=4?s=100" width="100px;" alt=""/>
    <br />
    <sub>
        <b>Luiz Carlos</b>
    </sub>
</a>

---

## Quadro Branco

- [Quadro Branco](./whiteboard.png)

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.
- [FC Tube sem padrão.fig](./FC%20Tube%20sem%20padrao.fig) — arquivo-fonte puro, sem tokens, cores, tipografia e espaçamento.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose
- Node.js v25+ (para rodar os testes E2E do Playwright no host)
- npm

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails, orquestração de upload multipart S3, streaming HTTP Byte-Range, download e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais, tokens de autenticação e vídeos.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (NestJS + FFmpeg) — consome jobs da fila BullMQ em container dedicado (`src/worker.main.ts`), extrai duração/metadados via `ffprobe` e gera thumbnails JPEG via `ffmpeg`.
- **Object Storage** (S3/MinIO) — armazenamento de vídeos até 10GB e thumbnails com upload multipart direto via URLs pré-assinadas (`AWS SDK v3`).
- **Message Queue** (Redis 7 + BullMQ) — fila de processamento assíncrono de vídeos (`video-processing`).

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (NestJS + PostgreSQL + Redis + MinIO + Video Worker + Mailpit)

```bash
cd nestjs-project

# Copie o arquivo de variáveis de ambiente
cp .env.example .env

# Sobe API, Video Worker, banco, Redis, MinIO (+ criação automática do bucket) e Mailpit
docker compose up -d

# Instala dependências (apenas na primeira vez; o video-worker aguarda node_modules e .env automaticamente)
docker compose exec nestjs-api npm install

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec -d nestjs-api npm run start:dev
```

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| Redis | `localhost:6379` |
| MinIO S3 API | http://localhost:9000 |
| MinIO Console | http://localhost:9001 (credenciais padrão: `streamtube` / `streamtube123`) |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` |

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Garanta que o .env.local existe (veja .env.example)
# API_URL aponta para o backend; SESSION_PASSWORD protege a sessão (iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project
docker compose exec nestjs-api npm test               # unitários + integração
docker compose exec nestjs-api npm run test:e2e       # end-to-end (HTTP via supertest)
docker compose exec nestjs-api npm run test:cov       # cobertura
```

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco real), `*.e2e-spec.ts` (end-to-end). Testes de integração/e2e rodam com `--runInBand`.

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base**, **Fase 02 — Autenticação** (backend + frontend) e **Fase 03 — Upload e Processamento de Vídeos** (backend) estão concluídas.

### Upload e Processamento de Vídeos (Fase 03 — Backend)

Fluxo assíncrono completo para vídeos de até **10 GiB** sem trafegar bytes pela API: pré-cadastro automático como `draft` na iniciação do upload multipart direto ao MinIO/S3 via URLs pré-assinadas, disparo automático na fila **BullMQ + Redis**, extração de duração/metadados (`ffprobe`) e captura de thumbnail JPEG (`ffmpeg`) em container dedicado (`video-worker`), transição de estados (`draft → processing → ready | failed`), identificador único `slug` (Base64url de 11 caracteres), streaming RFC 9110 `206 Partial Content` e download como anexo.

Endpoints de vídeo (`nestjs-project`):

| Método & Rota | Autenticação | Descrição |
|---------------|--------------|-----------|
| `POST /videos/uploads/initiate` | JWT (`access-token`) | Pré-cadastra vídeo em `draft` e inicia sessão multipart no S3/MinIO (até 10 GiB) |
| `POST /videos/:id/uploads/part-url` | JWT (`access-token`) | Gera URL pré-assinada PUT para envio direto de uma parte (`partNumber` 1..10000) |
| `POST /videos/:id/uploads/complete` | JWT (`access-token`) | Finaliza upload multipart, valida tamanho via `HeadObject`, muda para `processing` e enfileira job |
| `POST /videos/:id/uploads/abort` | JWT (`access-token`) | Aborta upload em `draft` no storage e remove o rascunho |
| `POST /videos/:id/retry-processing` | JWT (`access-token`) | Reenfileira processamento de vídeo em estado `failed` |
| `GET /videos/my` | JWT (`access-token`) | Lista todos os vídeos do canal do usuário autenticado |
| `GET /videos/:id/status` | JWT (`access-token`) | Consulta status detalhado e eventuais erros de processamento |
| `GET /videos/:slug` | Pública (`ready`) | Retorna metadados públicos e URLs de entrega de vídeo pronto |
| `GET /videos/:slug/stream` | Pública (`ready`) | Streaming HTTP Byte-Range (`206 Partial Content` / `416`) |
| `GET /videos/:slug/download` | Pública (`ready`) | Download do vídeo com `Content-Disposition: attachment` |
| `GET /videos/:slug/thumbnail` | Pública (`ready`) | Entrega da thumbnail JPEG extraída do frame do vídeo |

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

## 🛠️ Estrutura do Projeto

```
mba-ia-greenfield-project/
├── .agents/                             # Fundação de IA portada para Antigravity (rules + skills)
├── .claude/                             # Fundação de IA para Claude Code (agents + rules + skills)
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── decisions/                       # Decisões técnicas (incluindo phase-03-videos)
│   ├── phases/                          # Planos e implementação por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   ├── phase-02-auth-frontend/      # Auth (frontend)
│   │   └── phase-03-videos/             # Upload e processamento de vídeos (backend)
│   └── diagrams/
│       └── software-arch.mermaid        # Diagrama de arquitetura (C4)
├── nestjs-project/                      # Backend API + Worker (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── storage/                     # Serviço S3/MinIO (AWS SDK v3 multipart & streams)
│   │   ├── videos/                      # Upload, fila BullMQ, FFmpeg, streaming 206 e download
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   ├── database/                    # data-source, migrations e seeds
│   │   ├── worker-app.module.ts         # Módulo do worker assíncrono de vídeo
│   │   └── worker.main.ts               # Entrypoint standalone do container video-worker
│   ├── test/                            # Testes e2e
│   ├── compose.yaml                     # Docker Compose (API, Worker, Postgres, Redis, MinIO, Mailpit)
│   ├── Dockerfile.dev
│   ├── Dockerfile.worker
│   ├── AGENTS.md                        # Instruções do backend (Antigravity)
│   └── CLAUDE.md                        # Instruções do backend (Claude Code)
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── AGENTS.md                            # Instruções globais para IA (Antigravity)
├── CLAUDE.md                            # Instruções globais para IA (Claude Code)
├── FC Tube.fig                          # Design system do projeto (Figma)
├── whiteboard.png                       # Quadro branco do projeto
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Concluída (backend) |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, Mailer (Handlebars) |
| Banco de Dados | PostgreSQL 17 |
| Fila / Cache | Redis 7, BullMQ (`@nestjs/bullmq`) |
| Object Storage | S3-compatible (MinIO via AWS SDK v3) |
| Processamento de Mídia | FFmpeg / ffprobe (worker container dedicado) |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |
</content>
