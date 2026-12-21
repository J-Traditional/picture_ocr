FROM node:22-bookworm AS build
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV NPM_CONFIG_AUDIT=false
ENV NPM_CONFIG_FUND=false
ARG NPM_REGISTRY=https://registry.npmjs.org/

COPY package.json package-lock.json ./
RUN sed -i "s#https://registry.npmjs.org/#${NPM_REGISTRY}#g" package-lock.json \
    && npm ci --no-audit --no-fund

COPY index.html vite.config.ts tsconfig.json tailwind.config.js postcss.config.js ./
COPY public ./public
COPY src ./src
COPY electron/icon.ico ./electron/icon.ico
COPY scripts/generate-pwa-icons.mjs scripts/generate-service-worker.mjs ./scripts/

RUN npm run build

FROM nginxinc/nginx-unprivileged:1.30-alpine
USER root
COPY --chown=101:101 ops/nginx.conf /etc/nginx/conf.d/default.conf
COPY --chown=101:101 --from=build /app/dist /usr/share/nginx/html
USER 101:101
