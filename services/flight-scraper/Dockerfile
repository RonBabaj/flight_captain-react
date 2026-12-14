FROM mcr.microsoft.com/playwright:v1.49.1-jammy

WORKDIR /app
COPY package.json package-lock.json* ./
# Base image already ships Chromium/Firefox. Skip postinstall
# `npx playwright install … --with-deps` — it hung VPS image builds for 20m+.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev --ignore-scripts 2>/dev/null || npm install --omit=dev --ignore-scripts
COPY src ./src
COPY scripts ./scripts
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh
ENV PORT=3099
ENV PLAYWRIGHT_HEADLESS=0
EXPOSE 3099
CMD ["/docker-entrypoint.sh"]
