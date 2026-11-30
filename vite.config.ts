import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

export default defineConfig({
  base: "./",
  plugins: [basicSsl()],
  server: {
    host: true,
    port: 443,
    strictPort: true,
    allowedHosts: true,
  },
  preview: {
    host: true,
    port: 443,
    strictPort: true,
    allowedHosts: true,
  },
});
