# syntax=docker/dockerfile:1
FROM oven/bun:1.4.2-alpine AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=secret,id=registry_ca \
    if [ -f /run/secrets/registry_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/registry_ca; fi && \
    bun install --production --frozen-lockfile

FROM oven/bun:1.4.2-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY migrations ./migrations
# Preserve root ownership while supporting checkouts created with umask 077.
RUN chmod -R a+rX package.json bun.lock tsconfig.json LICENSE THIRD_PARTY_NOTICES.md src public scripts migrations
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const r=await fetch('http://127.0.0.1:3000/health');if(!r.ok)process.exit(1)"]
CMD ["bun", "run", "start"]
