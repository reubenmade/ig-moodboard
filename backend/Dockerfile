FROM node:20-slim

# yt-dlp is pinned so that (a) the version in production is the one in git, not
# whatever was current when the build cache was last cold, and (b) bumping this
# line is all it takes to roll it forward. The curl-cffi extra pulls the
# curl_cffi release that this yt-dlp version supports for --impersonate.
# TikTok/Instagram extractors break often: bump this first when downloads fail.
ARG YT_DLP_VERSION=2026.11.23

# Install ffmpeg, python3 (yt-dlp runtime dep), and build tools for native addons
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    make \
    g++ \
    && pip3 install "yt-dlp[default,curl-cffi]==${YT_DLP_VERSION}" faster-whisper --break-system-packages \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Bake the Whisper model into the image so transcription never downloads it at
# runtime. It lives outside /app/data (a volume) so the image's copy is what's used.
ENV WHISPER_MODELS_DIR=/app/models
RUN python3 -c "from faster_whisper.utils import download_model; print(download_model('tiny', cache_dir='/app/models'))"

COPY package.json ./
RUN npm install --omit=dev

COPY src/ ./src/

RUN mkdir -p /app/data/videos /app/data/models

EXPOSE 3001

# This image runs as one role only (the API server). /api/health is public and
# answers as soon as Express is listening; background work never blocks it.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "src/index.js"]
