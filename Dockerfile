FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npx playwright install --with-deps chromium

COPY . .

EXPOSE 10000
CMD ["node", "server.mjs"]
