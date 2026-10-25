FROM node:22-bookworm-slim AS agent-dependencies
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 python3-pandas \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @openai/codex@0.164.0 \
    && npm cache clean --force

FROM node:22-bookworm-slim AS bot
WORKDIR /opt/ponytail
COPY --chown=node:node telegram/ ./telegram/
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "telegram/bot.mjs"]

FROM agent-dependencies AS agent
WORKDIR /opt/ponytail
COPY --chown=node:node telegram/ ./telegram/
COPY --chown=node:node skills/ ./skills/
COPY --chown=node:node . /workspace/
RUN mkdir -p /home/node/.codex /data \
    && chown node:node /home/node/.codex /data
USER node
RUN git -C /workspace init -b main \
    && git -C /workspace add . \
    && git -C /workspace -c user.name=Ponytail -c user.email=ponytail@localhost commit -m "Initial workspace snapshot"
CMD ["node", "/opt/ponytail/telegram/agent.mjs"]
