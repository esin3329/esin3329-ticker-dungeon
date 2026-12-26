FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json tsconfig.client.json vite.config.ts ./
RUN npm ci || npm install
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-client ./dist-client
EXPOSE 3000
CMD ["npm", "start"]
