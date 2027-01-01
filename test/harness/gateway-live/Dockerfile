# The live run's machine (docs/gateway-live-run.md): Debian bookworm with Node 22.23.3 (the image's digest is pinned), the
# accounts and the root-owned code of docs/enforce-mode.md's reference layout. run.sh builds it; run.mjs fills it in.
FROM node:22.23.3-bookworm-slim@sha256:3ed98443660ff48413b5af19ecefce3b9d50845a901a43420d47cc63a9fddbe9

RUN apt-get update && apt-get install -y --no-install-recommends sudo openssl python3 python3-venv procps ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN useradd --system --user-group --home-dir /srv/mcpack-gate --no-create-home --shell /usr/sbin/nologin mcpack-gate \
  && useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin mcpack-agent \
  && useradd --system --user-group --home-dir /srv/mcpack-tools --no-create-home --shell /usr/sbin/nologin mcpack-tools \
  && useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin mcpack-standin
RUN install -d -m 0755 /opt/mcpack-node/bin /opt/mcpack-gate /opt/mcpack-tools /opt/mcpack-upstream/node /opt/mcpack-upstream/python \
    /srv/mcpack-gate \
  && install -m 0755 /usr/local/bin/node /opt/mcpack-node/bin/node \
  && install -d -m 0700 /keys \
  && install -d -o mcpack-gate -g mcpack-gate -m 0700 /srv/mcpack-gate/private /srv/mcpack-gate/files \
  && install -d -o mcpack-tools -g mcpack-tools -m 0700 /srv/mcpack-tools

COPY requirements.txt /tmp/requirements.txt
RUN python3 -m venv --copies /opt/mcpack-upstream/python \
  && /opt/mcpack-upstream/python/bin/pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt

# The npm packages at the versions and hashes of deps/package-lock.json, then MCPack from `npm pack`.
COPY deps/ /opt/mcpack-gate/
RUN cp /opt/mcpack-gate/package.json /opt/mcpack-gate/package-lock.json /opt/mcpack-tools/ \
  && cp /opt/mcpack-gate/package.json /opt/mcpack-gate/package-lock.json /opt/mcpack-upstream/node/ \
  && for dir in /opt/mcpack-gate /opt/mcpack-tools /opt/mcpack-upstream/node; do (cd "$dir" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) || exit 1; done
COPY mcpack.tgz /tmp/mcpack.tgz
RUN cd /opt/mcpack-gate && npm install --no-save --omit=dev --ignore-scripts --no-audit --no-fund /tmp/mcpack.tgz
COPY gate.mjs /opt/mcpack-gate/gate.mjs
COPY servers.mjs /opt/mcpack-tools/servers.mjs
COPY guards.mjs run.mjs /opt/mcpack-gate/harness/
RUN chmod -R go-w /opt
ENTRYPOINT ["/opt/mcpack-node/bin/node", "/opt/mcpack-gate/harness/run.mjs"]
