FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl libgomp1 \
  && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
  && npx playwright install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/*

COPY . .

RUN mkdir -p /app/secrets/cookies

EXPOSE 10000
CMD ["node", "--expose-gc", "server.mjs"]
