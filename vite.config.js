import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { vrServerPlugin } from './vr-server/vrServerPlugin.js'

// https://vite.dev/config/
export default defineConfig({
  // DevTools injects an unauthorized badge on LAN phone clients.
  devtools: false,
  // vrServerPlugin: mobile VR bridge (WebSocket /__vr, LAN info, https port for phone sensors)
  plugins: [react(), vrServerPlugin()],
  // listen on all interfaces so phones / tablets on the same Wi-Fi can open http://<this-PC-IP>:5173
  server: { host: true },
  preview: { host: true },
})
