FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --omit=optional --no-audit --no-fund

COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV PORT=4000
ENV RELEASES_DIR=/srv/releases

EXPOSE 4000

USER node

CMD ["node", "src/server.js"]
