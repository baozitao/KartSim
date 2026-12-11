FROM node:22-bookworm-slim

WORKDIR /opt/kartsim/client
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/src ./src

WORKDIR /opt/kartsim/kart-ai-lab
COPY kart-ai-lab/package.json kart-ai-lab/package-lock.json ./
RUN npm ci --no-audit --no-fund && install -d -o node -g node /var/lib/kart-ai
COPY kart-ai-lab/src ./src
COPY kart-ai-lab/public ./public
COPY kart-ai-lab/scripts ./scripts
COPY kart-ai-lab/tests ./tests

ENV HOST=0.0.0.0 KARTSIM_ROOT=/opt/kartsim KART_AI_DATA=/var/lib/kart-ai
USER node
CMD ["npm", "start"]
