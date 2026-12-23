FROM node:22-alpine AS build
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.26.0 --activate
COPY . .
RUN pnpm install --frozen-lockfile
ARG SERVICE_PACKAGE
RUN test -n "$SERVICE_PACKAGE" && pnpm --filter "$SERVICE_PACKAGE..." build
RUN pnpm --filter "$SERVICE_PACKAGE" deploy --prod --legacy /out

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.HEALTHCHECK_PORT||process.env.API_GATEWAY_PORT||4000; fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
