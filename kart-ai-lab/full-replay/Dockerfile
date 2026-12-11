FROM node:22-bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*

FROM runtime AS upstream
ARG KARTSIM_VIEWER_REVISION=a8b2640c15fc4f06412d46f231b8e3557d608acd

WORKDIR /opt/kartsim
ADD https://codeload.github.com/kbl13350/KartSim/tar.gz/${KARTSIM_VIEWER_REVISION} /tmp/kartsim.tar.gz
RUN upstream="KartSim-${KARTSIM_VIEWER_REVISION}" \
    && tar -xzf /tmp/kartsim.tar.gz --strip-components=1 \
       "$upstream/client/package.json" "$upstream/client/package-lock.json" "$upstream/client/src" \
       "$upstream/kart-train/webclone/bench/action-space.ts" \
       "$upstream/kart-train/webclone/bench/esbuild-bench.mjs" \
       "$upstream/kart-train/webclone/bench/ksv-merge.ts" \
       "$upstream/kart-train/webclone/race" "$upstream/kart-train/webclone/race-viewer" \
       "$upstream/kart-train/webclone/upstream" "$upstream/kart-train/webclone/upstream_src.py" \
    && mkdir -p kart-train/webclone/KartSim-src \
    && mv client kart-train/webclone/KartSim-src/ \
    && cp kart-train/webclone/bench/ksv-merge.ts kart-train/webclone/bench/esbuild-bench.mjs \
       kart-train/webclone/race/race-format.mjs kart-train/webclone/KartSim-src/client/

RUN python3 - <<'PY'
from pathlib import Path
import sys

webclone = Path('kart-train/webclone')
sys.path.insert(0, str(webclone))
from upstream_src import apply_patch

for patch in sorted((webclone / 'upstream').glob('*.patch')):
    state = apply_patch(webclone / 'KartSim-src', patch.read_text(encoding='utf-8'))
    if state not in ('applied', 'done'):
        raise SystemExit(f'{patch.name}: {state}')
PY

WORKDIR /opt/kartsim/kart-train/webclone/KartSim-src/client
RUN npm ci --no-audit --no-fund \
    && node esbuild-bench.mjs ksv-merge.ts ksv-merge.mjs

FROM runtime
COPY --from=upstream /opt/kartsim/kart-train/webclone /opt/kartsim/kart-train/webclone
WORKDIR /full-replay
COPY serve.py recording.mjs embedded.css ./
USER node
ENTRYPOINT ["python3", "/full-replay/serve.py"]
