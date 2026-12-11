FROM node:22-slim

# python3 runs the yt-dlp Linux build, xz-utils unpacks the ffmpeg archive
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 xz-utils ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Binaries live outside /data, so mounting a volume there does not hide them
ENV DATA_DIR=/opt/youtube-downloader \
    OUTPUT_DIR=/data \
    PORT=3000

COPY package.json yarn.lock ./
RUN yarn install --production --frozen-lockfile --ignore-scripts

COPY src/core ./src/core
RUN node -e "const d = require('./src/core/dependencies'); \
  d.install('yt-dlp').then(() => d.install('ffmpeg')) \
  .catch((e) => { console.error(e); process.exit(1) })"

COPY src ./src

EXPOSE 3000
CMD ["node", "src/server/index.js"]
