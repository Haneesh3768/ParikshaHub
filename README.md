# ParikshaHub

Take-home assessment project for a fictional state recruitment examination platform.

See IMPLEMENTATION_PLAN.md for phase status and acceptance criteria.

## Start

Requirements: Docker with Docker Compose.

    docker compose up --build -d

PostgreSQL is available on localhost:5433. Candidate, examination, and integration APIs expose the health route on ports 3001, 3002, and 3003. RabbitMQ management is at http://localhost:15672 (local credentials: pariksha / local-only-change-me). The local S3-compatible endpoint is at http://localhost:8333.

Stop containers and keep local data:

    docker compose down

Remove local demo data volumes:

    docker compose down -v

These credentials are for local development only. Replace them before any public deployment.