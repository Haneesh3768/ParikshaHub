FROM node:24-alpine
WORKDIR /workspace
RUN npm install --global pnpm@12.26.0
COPY . .
RUN pnpm install --frozen-lockfile
CMD ["pnpm", "--filter", "@parikshahub/candidate-api", "dev"]