# BotsTeam Autonomous Commerce V2 — staging/production image (P8-01).
# One image runs either service: SERVICE=storefront (default) or
# SERVICE=api — see scripts/start-service.sh. Node 24, no build
# step (the code is plain ESM), npm ci for the workspace.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY apps ./apps
COPY scripts ./scripts
RUN npm ci --ignore-scripts --omit=dev
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "scripts/start-service.mjs"]
