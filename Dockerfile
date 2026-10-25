FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git python3 python3-pandas \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/ponytail
COPY --chown=node:node . .

USER node
CMD ["bash"]
