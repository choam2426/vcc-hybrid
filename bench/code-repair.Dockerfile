FROM node:24.22.1-bookworm-slim AS node

FROM vcc-compact-repair:9dd9a3f
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && useradd -m -u 1000 agent
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev
ENV CB_DATA_REVISION=ff20521e6a2293ba74317efb076f0c338ca5fb6b \
    CB_DATA_CACHE=/cache/data CB_WORK_ROOT=/cache/work CB_VENV_ROOT=/cache/venv
ENTRYPOINT ["node", "/app/bench/code-repair-runner.mjs"]
