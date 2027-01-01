# The gate's image for test/harness/hosts/run.ts: a Linux machine with docs/enforce-mode.md's reference layout, made by
# the separate-user job's own installer, and no key in any layer. For tests only: the accounts and tokens are throwaway.
FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends sudo gnupg iptables iproute2 curl openssl
COPY . /repo
WORKDIR /repo
ENV CI=true
RUN npm ci && npm run build
RUN test/harness/separate-user/setup-accounts.sh --workspace /repo
# The page's line gives the gate's account its fixed number, in place of the installer's (run.ts gives the text).
ARG GATE_ACCOUNT
RUN userdel mcpack-gate && sh -euc "$GATE_ACCOUNT"
# The installer writes the tool server's credential and the upstream's into memory; the two test values the harness
# needs again are kept in /root/staged.
RUN --mount=type=tmpfs,target=/run sh -c '\
  test/harness/separate-user/install-fixture.sh --no-keys && mkdir -m 0700 /root/staged && \
  cp /run/mcpack-keys/tool-token /run/mcpack-approver/approver.token /root/staged/'
CMD ["setpriv", "--reuid=mcpack-gate", "--regid=mcpack-gate", "--init-groups", "/usr/local/sbin/mcpack-gate-launcher"]
