# One image, four services: docker-compose.yml picks which one each container runs.
# There is nothing to compile, and node:24-slim exists for x86 and 64-bit ARM (Raspberry Pi).
FROM node:24-slim
ENV NODE_ENV=production NODE_NO_WARNINGS=1 DATA_DIR=/data CA_DIR=/ca
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit && npm cache clean --force
COPY src ./src
RUN mkdir /data /ca && chown node:node /data /ca && chmod 700 /ca
USER node
CMD ["node", "src/dns/main.ts"]
