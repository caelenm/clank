import { render } from "solid-js/web"
import "./index.css"
import { App } from "./app"

render(() => <App />, document.getElementById("root")!)

// Installable as an app (web/public/manifest.webmanifest): on Android and desktop from the
// browser's menu, on iOS from Share → Add to Home Screen. The service worker adds the offline
// page, and browsers only allow one in a secure context: http://localhost is one, an http:// LAN
// address is not, so there it is skipped rather than failing in the console.
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => {})
}
