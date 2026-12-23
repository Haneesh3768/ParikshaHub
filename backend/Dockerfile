FROM node:22-alpine AS build
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.26.0 --activate
COPY . .
RUN pnpm install --frozen-lockfile
ARG SERVICE_PACKAGE
RUN test -n "$SERVICE_PACKAGE" && pnpm build
RUN pnpm --filter "$SERVICE_PACKAGE" deploy --prod /out

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
CMD ["pnpm", "start"]
