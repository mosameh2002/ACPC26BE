# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS frontend-build
WORKDIR /build/frontend
COPY --from=frontend package*.json ./
RUN npm ci
COPY --from=frontend . ./
RUN npm run build

FROM node:24-bookworm-slim AS backend-dependencies
WORKDIR /build/backend
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3001 HOST=0.0.0.0 FRONTEND_DIR=/app/frontend
WORKDIR /app/backend
COPY --from=backend-dependencies /build/backend/node_modules ./node_modules
COPY package*.json ./
COPY src ./src
COPY --from=frontend-build /build/frontend/dist /app/frontend
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "src/start.js"]
