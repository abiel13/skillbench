FROM --platform=linux/amd64 node:26.15.0-bookworm-slim@sha256:da84d761a68a1237f1305159c7230fb84b9b8f9c1ad14b59be8042c853902a40

ARG CODEX_CLI_VERSION=0.177.1
LABEL org.skillbench.runtime-profile="skillbench-linux-codex-v3" \
  org.skillbench.codex-version="0.177.1" \
  org.skillbench.task="cart-zero"

RUN npm install --global --omit=dev "@openai/codex@${CODEX_CLI_VERSION}" \
  && groupadd --gid 10001 skillbench \
  && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin skillbench \
  && mkdir -p /opt/skillbench /run/codex-home /workspace \
  && chown 10001:10001 /run/codex-home /workspace

COPY examples/cart-zero/runtime/config.toml /opt/skillbench/config.toml
COPY examples/cart-zero/runtime/preflight.mjs /opt/skillbench/preflight.mjs
COPY examples/cart-zero/runtime/protected-canary.txt /opt/skillbench/protected-canary.txt
COPY examples/cart-zero/runtime/launch.mjs /opt/skillbench/launch.mjs
RUN chmod -R a-w /opt/skillbench

ENV CODEX_HOME=/run/codex-home \
  HOME=/run/codex-home \
  TMPDIR=/tmp \
  SKILLBENCH_CODEX_VERSION=0.177.1
USER 10001:10001
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/skillbench/launch.mjs"]
