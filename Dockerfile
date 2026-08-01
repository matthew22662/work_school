FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p tmp
ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
