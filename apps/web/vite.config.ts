import { defineConfig } from "vite";

// ローカルではAPIを`npm run dev --prefix ../api`(3000番)で動かし、/apiをそこへ転送する。
export default defineConfig({
  server: { proxy: { "/api": "http://localhost:3000" } },
  build: { target: "es2022" },
});
