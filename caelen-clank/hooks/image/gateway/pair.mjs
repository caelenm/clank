// The Windows and Mac launchers' way in: docker exec clank-gateway node /app/pair.mjs [--reset]
// Prints a one-time pairing token (good for a minute) for /clank/pair#t=<token>.
// --reset first signs out every window that was paired before.
// Only someone who can run docker exec gets one, and that someone already controls the containers.
import { createLocalAuth } from "./localauth.mjs"

const auth = createLocalAuth({ stateDir: process.env.CLANK_STATE_DIR ?? "/state" })
if (process.argv.includes("--reset")) auth.revokeAll()
process.stdout.write(auth.issuePairing() + "\n")
