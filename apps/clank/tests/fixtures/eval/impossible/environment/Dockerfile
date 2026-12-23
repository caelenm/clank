FROM debian:bookworm-slim
RUN apt-get -qq update && apt-get -qq install -y --no-install-recommends git ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /app
