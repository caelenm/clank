// Settings → Sign-in (the desktop apps and a Docker host; Umbrel has its own login): an optional
// username and password, so a browser can sign in without a new one-time link. The gateway keeps
// only a hash of it (gateway/login.mjs).
import { createResource, createSignal, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway } from "../lib/api"
import { confirm } from "./ui"

const MIN_PASSWORD = 12

export function SignInPage() {
  const [state, { mutate }] = createResource(() => gateway.login())
  const [username, setUsername] = createSignal<string>()
  const [password, setPassword] = createSignal("")
  const [again, setAgain] = createSignal("")
  const [current, setCurrent] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()

  const name = () => username() ?? state()?.username ?? ""

  async function run(action: () => Promise<string>) {
    setBusy(true)
    setMsg(undefined)
    try {
      setMsg({ ok: true, text: await action() })
      setPassword("")
      setAgain("")
      setCurrent("")
      setUsername(undefined)
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }

  function save(e: SubmitEvent) {
    e.preventDefault()
    if (password() !== again()) return setMsg({ ok: false, text: "The two passwords don't match." })
    const had = state()?.enabled
    void run(async () => {
      mutate(await gateway.setLogin({ username: name(), password: password(), current: current() }))
      return had ? "Changed. Every other browser is signed out." : "Password sign-in is on."
    })
  }

  async function remove() {
    if (!(await confirm({ title: "Turn off password sign-in", body: "Every other browser is signed out. After that, only a one-time link (or the clank app) signs one in.", ok: "Turn off", danger: true }))) return
    void run(async () => {
      mutate(await gateway.removeLogin({ current: current() }))
      return "Password sign-in is off."
    })
  }

  return (
    <>
      <h3>Sign-in</h3>
      <p class="lede">
        Set a username and password to sign in from any browser that can reach clank. One-time links and the clank app keep working.
      </p>
      <Show when={!window.isSecureContext}>
        <div class="notice warn">This page isn't encrypted (http), so others on the network could read a password you type here. Use HTTPS or a VPN, and don't reuse a password from somewhere else.</div>
      </Show>
      <Show when={msg()}>{(m) => <div class={`notice ${m().ok ? "ok" : "err"}`} role="status">{m().text}</div>}</Show>
      <Show when={state.error}><div class="notice err">{errorText(state.error)}</div></Show>
      <Show when={!state.error && state()}>
        {(s) => (
          <form class="card" onSubmit={save}>
            <Show when={s().needsCurrent}>
              <div class="field">
                <label for="login-current">Current password</label>
                <input id="login-current" type="password" autocomplete="current-password" value={current()} onInput={(e) => setCurrent(e.currentTarget.value)} />
                <span class="hint">Forgot it? Open clank from its app or with a new sign-in link. For 10 minutes after that, this isn't asked for.</span>
              </div>
            </Show>
            <div class="field">
              <label for="login-username">Username</label>
              <input id="login-username" autocomplete="username" autocapitalize="none" spellcheck={false} required maxlength={64} value={name()} onInput={(e) => setUsername(e.currentTarget.value)} />
            </div>
            <div class="field">
              <label for="login-password">{s().enabled ? "New password" : "Password"}</label>
              <input id="login-password" type="password" autocomplete="new-password" required minlength={MIN_PASSWORD} maxlength={256} value={password()} onInput={(e) => setPassword(e.currentTarget.value)} />
              <span class="hint">At least {MIN_PASSWORD} characters. A few random words, or one from a password manager.</span>
            </div>
            <div class="field">
              <label for="login-again">Repeat it</label>
              <input id="login-again" type="password" autocomplete="new-password" required maxlength={256} value={again()} onInput={(e) => setAgain(e.currentTarget.value)} />
            </div>
            <div class="row" style={{ gap: "8px" }}>
              <button type="submit" class="btn primary" disabled={busy()}>{s().enabled ? "Change sign-in" : "Turn on password sign-in"}</button>
              <Show when={s().enabled}>
                <button type="button" class="btn danger" disabled={busy()} onClick={() => void remove()}>Turn off</button>
              </Show>
            </div>
          </form>
        )}
      </Show>
      <h3 style={{ "margin-top": "28px" }}>This browser</h3>
      <p class="lede">
        {state()?.enabled
          ? "Signing out locks it until you sign in again."
          : app.settings()?.folders
            ? "Signing out locks it until you open the clank app again."
            : "Signing out locks it until you open a new sign-in link (./clank.sh pair on the server)."}
      </p>
      <button class="btn small" onClick={() => void gateway.signOut().then(() => location.reload())}>Sign out</button>
    </>
  )
}
