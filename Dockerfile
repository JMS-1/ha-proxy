FROM mcr.microsoft.com/playwright:v1.66.1-noble

WORKDIR /app

COPY package.json ./

RUN npm install --omit=dev

COPY index.mjs ./

ENV NODE_ENV=production

EXPOSE 29492

CMD ["node", "index.mjs"]
