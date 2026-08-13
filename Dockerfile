# Build stage
FROM node:26-alpine as build

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .
RUN npm run build

# Serve stage
FROM node:26-alpine

WORKDIR /app

# Guide planning renders official llm-d Kustomize overlays and inspects an
# available Kubernetes context. Git is required by remote Kustomize URLs.
RUN apk add --no-cache curl git kubectl

# Install production dependencies for server
COPY package*.json ./
RUN npm install --omit=dev

# Copy server and built assets
COPY server ./server
COPY src/utils ./src/utils
COPY --from=build /app/dist ./dist

ENV PORT=8080
EXPOSE 8080

CMD ["npm", "start"]
