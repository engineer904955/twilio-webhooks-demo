FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
EXPOSE 3000
VOLUME ["/app/data"]
# Set DATABASE_URL for Postgres, or the embedded database is stored in /app/data. APP_SECRET is required.
CMD ["node", "src/start.ts"]
