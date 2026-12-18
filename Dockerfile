FROM node:22-alpine

# `ss` reads the host network namespace through network_mode: host.
RUN apk add --no-cache iproute2

WORKDIR /app
RUN mkdir -p /app/data
COPY package.json ./
COPY lib ./lib
COPY public ./public
COPY server.js ./

EXPOSE 5556
CMD ["node", "server.js"]
