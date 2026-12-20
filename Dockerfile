# O pawncc é um executável Linux de 32 bits, então a imagem precisa das libs i386.
FROM node:20-bookworm-slim

RUN dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends libc6:i386 libstdc++6:i386 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
RUN chmod +x compiler/pawncc

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
