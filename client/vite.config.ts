import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: true, // Listen on all addresses, including LAN and public IPs
    port: 7292,
    // Vite rejects unknown Host headers (DNS-rebinding protection). IPs and
    // localhost are always allowed; '.ts.net' allows any Tailscale MagicDNS
    // name. Add more hosts with REMOTE_ITERM_ALLOWED_HOSTS=host1,host2.
    allowedHosts: [
      '.ts.net',
      ...(process.env.REMOTE_ITERM_ALLOWED_HOSTS || '').split(',').map(h => h.trim()).filter(Boolean),
    ],
  },
  optimizeDeps: {
    // Global installs live under a node_modules directory. Vite's dependency
    // scanner globs for **/*.html but hardcodes an ignore of **/node_modules/**,
    // so the project's own index.html gets excluded and nothing gets pre-bundled
    // (socket.io-client's CJS dep "debug" is then served raw, which has no ESM
    // default export -> "does not provide an export named 'default'").
    // A literal (non-glob) entry bypasses that ignore filter.
    entries: 'index.html',
  }
})
