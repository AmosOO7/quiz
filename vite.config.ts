import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// https://vite.dev/config/
const serverTimePlugin = (): Plugin => ({
  name: "server-time-endpoint",
  configureServer(server) {
    server.middlewares.use("/.netlify/functions/server-time", (request, response) => {
      if (request.method !== "GET") {
        response.statusCode = 405;
        response.end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ serverTime: Date.now() }));
    });
  },
});

export default defineConfig({
  plugins: [react(), serverTimePlugin()],
  resolve: {
    dedupe: ["@firebase/app"],
  },
})
