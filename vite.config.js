import { defineConfig } from 'vite';

// relative base so the build works under https://<user>.github.io/crash/
export default defineConfig({
  base: './',
  worker: { format: 'es' },
});
