FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app

COPY package.json tsconfig.json ./
RUN npm install --omit=dev && npm install tsx

COPY src ./src

ENV NODE_ENV=production
ENV PLAYWRIGHT_HEADLESS=true

# Run as non-root pwuser provided by official Playwright image
USER pwuser

STOPSIGNAL SIGTERM
CMD ["npx", "tsx", "src/worker.ts"]
