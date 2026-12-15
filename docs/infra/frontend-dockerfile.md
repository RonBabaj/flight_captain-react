# frontend/Dockerfile

Source of truth: `frontend/Dockerfile`

Multi-stage: Expo web export in the builder, nginx serves `dist/` in production.
GitHub Actions and `docker-compose.build.yml` both use this path so the VPS does
not need a host-side `npm ci` / `expo export` for image builds.

```dockerfile
FROM node:20-bookworm AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY . .

ENV EXPO_PUBLIC_API_BASE_URL=https://api.fly-fix.com
RUN npm run build


FROM nginx:alpine

COPY --from=builder /app/dist/ /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
```
