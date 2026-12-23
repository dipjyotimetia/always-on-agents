# The published image with what Docker Sandboxes expects of a workload: an `agent`
# user (uid 1000, which owns the mounted workspace), bash, curl, git and a CA store.
ARG NIGHTPORTER_TAG=latest
ARG NIGHTPORTER_IMAGE=ghcr.io/dipjyotimetia/nightporter
FROM ${NIGHTPORTER_IMAGE}:${NIGHTPORTER_TAG}
USER root
RUN if ! command -v curl >/dev/null; then \
      apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*; \
    fi \
 && if getent passwd 1000 >/dev/null; then userdel "$(getent passwd 1000 | cut -d: -f1)"; fi \
 && if getent group 1000 >/dev/null; then groupdel "$(getent group 1000 | cut -d: -f1)"; fi \
 && groupadd --gid 1000 agent \
 && useradd --uid 1000 --gid agent --create-home --shell /bin/bash agent \
 && install -d -o agent -g agent /home/agent/workspace \
 && chown -R agent:agent /var/lib/nightporter /run/nightporter \
 && touch /etc/sandbox-persistent.sh
COPY --chmod=0755 nightporter /usr/local/bin/nightporter
# DOCKER_LOOPBACK: sandbox ports are published on this machine's loopback address only.
ENV HOME=/home/agent \
    BASH_ENV=/etc/sandbox-persistent.sh \
    DOCKER_LOOPBACK=true
USER agent
WORKDIR /home/agent/workspace
# What an attached terminal opens. The agent itself is started by the kit's startup hook.
ENTRYPOINT ["bash"]
