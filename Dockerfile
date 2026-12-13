# syntax=docker/dockerfile:1

# --- Etapa de compilación: dependencias completas y build de TypeScript ---
FROM node:24-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- Imagen final: solo dist y dependencias de producción ---
FROM node:24-alpine3.24
# Parches de seguridad del sistema base; se quitan npm, npx y corepack, que no se usan en ejecución.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production
WORKDIR /app
# Los archivos quedan de root y solo legibles por el usuario node: el proceso no puede modificarlos.
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
