FROM node:24-alpine AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
COPY --from=build /build/dist ./
RUN mkdir /data && chown node:node /data
USER node
ENV ENSEMBLE_HOST=0.0.0.0 ENSEMBLE_DATA_DIR=/data
VOLUME /data
EXPOSE 4600
HEALTHCHECK CMD wget -qO- http://127.0.0.1:4600/healthz || exit 1
CMD ["node", "server.mjs"]
