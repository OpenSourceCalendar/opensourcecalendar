# Build from the repository's top folder: docker build -f docker/Dockerfile -t open-source-calendar .
FROM --platform=$BUILDPLATFORM node:22-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && node docker/prepare.mjs /app

# Cloudflare's open-source Workers server. Its database, file storage and timer are marked experimental,
# so the version is fixed: test before raising it.
FROM docker.io/cloudflare/workerd:1.20261210.1
COPY --from=build /app /app/
CMD ["--experimental", "--data-dir=/data", "--env-file=/run/osc.env"]
