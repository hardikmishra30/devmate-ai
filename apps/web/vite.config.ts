import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const local = { host: '127.0.0.1', port: 5173, strictPort: true };
export default defineConfig({
  plugins: [react(), tailwind()],
  server: { ...local, fs: { allow: [import.meta.dirname, '../../node_modules'] } },
  preview: local,
});
