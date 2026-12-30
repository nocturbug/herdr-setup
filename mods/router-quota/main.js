import { View, div } from "gpui-kit";
import { Button, v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { connect } from "net";
import { appHome, readTextFile, writeTextFile, exec, theme, checking, layout, window, props, openOverlay, closeOverlay, nextCommand, run } from "herdr";
import { quotaTone, formatRelativeDuration, formatUpdatedAge } from "./model.js";
import { normalizeRouterConfig, normalizeApiPath, validateApiToken, endpointKey, resetStateForDestinationChange } from "./config.js";
import { createRouterGet, readQuota } from "./source.js";
import { lanHttp, isPrivateLanHttpUrl } from "./lan-http.js";

const MIN_429_COOLDOWN_MS = 60_000;
const MAX_429_COOLDOWN_MS = 600_000;

// Module-private ephemeral handoff between dialog overlays and the polling instance.
// Never exposed to globalThis, shared(), localStorage, props(), config files, logs, or command args.
let pendingSettingsHandoff = null;
let pendingLoginHandoff = null;
let activeSessionEndpointKey = null;

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function sidebarHidden() {
  const sidebar = findNode(layout(), "sidebar");
  return Boolean(sidebar?.hidden);
}

function isRailMode() {
  const sidebar = findNode(layout(), "sidebar");
  const px = sidebar?.size?.px;
  return typeof px === "number" && px < 160;
}

export default class RouterQuota extends View {
  init(_props, cx) {
    const p = props();
    this.overlayId = p?.overlay ?? null;
    this.isSettingsOverlay = Boolean(p?.overlay && p?.mode === "settings");
    this.isLoginOverlay = Boolean(p?.overlay && p?.mode === "login");
    this.isReadOnlyOverlay = Boolean(p?.overlay && !this.isSettingsOverlay && !this.isLoginOverlay);

    if (this.isSettingsOverlay) {
      this.initSettingsOverlay(cx);
      return;
    }
    if (this.isLoginOverlay) {
      this.initLoginOverlay(p, cx);
      return;
    }

    this.snapshot = p?.snapshot ?? null;
    this.config = null;
    this.configLoaded = false;
    this.loading = false;
    this.inFlight = false;
    this.pendingRefresh = null;
    this.lastRefreshStartedAt = 0;
    this.generation = 0;
    this.error = null;
    this.authRequired = false;
    this.authStatus = null;
    this.cooldownMs = 0;
    this.backoffUntil = 0;
    this.collapsed = new Set();
    // Single active endpoint session auth in memory only; never persisted or retained across endpoint changes.
    this.sessionAuth = null;
    this.lanSession = null;
    this.scroll = ScrollHandle.new();
    this.focus = cx.focus_handle();

    if (checking() || this.isReadOnlyOverlay) return;

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "settings") {
          this.openSettings();
        } else if (cmd === "login") {
          this.openLogin();
        } else if (cmd === "apply-settings") {
          const handoff = pendingSettingsHandoff;
          pendingSettingsHandoff = null;
          if (handoff) {
            this.applySettingsHandoff(handoff);
            cx.notify();
            this.refresh(cx, { manual: true });
          }
        } else if (cmd === "apply-login") {
          const handoff = pendingLoginHandoff;
          pendingLoginHandoff = null;
          if (handoff && handoff.endpointKey === endpointKey(this.config)) {
            this.clearLanSession();
            this.lanSession = { key: handoff.endpointKey, client: handoff.client };
            this.generation += 1;
            this.snapshot = null;
            this.cooldownMs = 0;
            this.backoffUntil = 0;
            this.error = null;
            this.authRequired = false;
            this.authStatus = null;
            cx.notify();
            this.refresh(cx, { manual: true });
          }
        } else if (cmd === "focus") {
          this.focus.focus();
          cx.notify();
        }
      }
    });

    this.loadAndRefresh(cx);
    cx.timer.every(60000, (cx) => {
      if (!this.shouldPoll()) return;
      const minIntervalMs = (this.config?.refreshSeconds ?? 60) * 1000;
      if (this.lastRefreshStartedAt && Date.now() - this.lastRefreshStartedAt < minIntervalMs) return;
      this.refresh(cx, { manual: false });
    });
  }

  initSettingsOverlay(cx) {
    const urlInput = InputState.new({
      placeholder: "https://router.example/9router or http://192.168.100.10:20128",
      value: "",
    });
    const apiPathInput = InputState.new({
      placeholder: "/api",
      value: "/api",
    });
    const tokenInput = InputState.new({
      placeholder: "Optional HTTPS Bearer token (session only)",
      value: "",
    });
    tokenInput.set_masked(true);

    this.settingsInputs = {
      url: urlInput,
      apiPath: apiPathInput,
      token: tokenInput,
      focus: cx.focus_handle(),
    };
    this.settingsState = {
      ready: false,
      expectedRaw: null,
      diskRefreshSeconds: 60,
      error: null,
      saving: false,
      clearToken: false,
    };
    this.settingsLoadId = 1;

    if (checking()) {
      this.settingsState.ready = true;
      return;
    }

    urlInput.focus();
    const loadId = this.settingsLoadId;
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(`${appHome()}/mods/router-quota/config.local.json`);
        if (!this.settingsInputs || !this.settingsState || this.settingsLoadId !== loadId) return;

        this.settingsState.expectedRaw = raw;
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              if (typeof parsed.baseUrl === "string") urlInput.set_value(parsed.baseUrl);
              if (typeof parsed.apiPath === "string" && parsed.apiPath) apiPathInput.set_value(parsed.apiPath);
              try {
                const valid = normalizeRouterConfig(parsed);
                this.settingsState.diskRefreshSeconds = valid.refreshSeconds;
                urlInput.set_value(valid.baseUrl);
                apiPathInput.set_value(valid.apiPath ?? "/api");
              } catch {
                // Keep raw inputs for user repair while preserving CAS expected snapshot.
              }
            } else {
              this.settingsState.error = "Existing config.local.json has invalid structure; Save will overwrite it.";
            }
          } catch {
            this.settingsState.error = "Existing config.local.json is invalid JSON; Save will overwrite it.";
          }
        }
        this.settingsState.ready = true;
      } catch (err) {
        if (!this.settingsInputs || !this.settingsState || this.settingsLoadId !== loadId) return;
        this.settingsState.error = String(err?.message || err || "Failed to read config.local.json");
      } finally {
        if (this.settingsLoadId === loadId) cx.notify();
      }
    });
  }

  initLoginOverlay(p, cx) {
    const rawBaseUrl = typeof p?.baseUrl === "string" ? p.baseUrl : "";
    let apiPath = "/api";
    try {
      apiPath = normalizeApiPath(p?.apiPath);
    } catch {}
    const validLan = isPrivateLanHttpUrl(rawBaseUrl);

    const passwordInput = InputState.new({
      placeholder: "9Router dashboard password",
      value: "",
    });
    passwordInput.set_masked(true);
    passwordInput.on("submit", (_e, cx) => this.submitLogin(cx));

    this.loginInput = passwordInput;
    this.loginFocus = cx.focus_handle();
    this.loginTarget = validLan ? { baseUrl: rawBaseUrl, apiPath } : null;
    this.loginState = {
      submitting: false,
      error: validLan ? null : "LAN login requires a literal private IPv4 or loopback HTTP address.",
    };
    this.loginAttemptId = 0;

    if (!checking()) {
      passwordInput.focus();
    }
  }

  releaseLoginInput() {
    if (!this.loginInput) return;
    try { this.loginInput.set_value(""); } catch {}
    try { this.loginInput.release(); } catch {}
    try { this.loginFocus?.release(); } catch {}
    this.loginInput = null;
    this.loginFocus = null;
  }

  closeLoginOverlay() {
    this.loginAttemptId += 1;
    this.releaseLoginInput();
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  async close() {
    if (this.isSettingsOverlay) {
      this.settingsLoadId += 1;
      this.releaseSettingsInputs();
      return;
    }
    if (this.isLoginOverlay) {
      this.loginAttemptId += 1;
      this.releaseLoginInput();
      return;
    }
    if (!this.isReadOnlyOverlay) {
      this.setSessionToken(null, null);
      this.clearLanSession();
      pendingSettingsHandoff = null;
      pendingLoginHandoff = null;
    }
  }

  clearLanSession() {
    if (this.lanSession?.client) {
      try { this.lanSession.client.clearCookie(); } catch {}
    }
    this.lanSession = null;
  }

  logoutLanSession(cx) {
    this.clearLanSession();
    this.generation += 1;
    this.snapshot = null;
    this.cooldownMs = 0;
    this.backoffUntil = 0;
    this.authRequired = true;
    this.authStatus = 401;
    this.error = "Signed out of LAN 9Router session.";
    cx.notify();
  }

  getSessionToken(key) {
    return key && this.sessionAuth && this.sessionAuth.key === key ? this.sessionAuth.token : null;
  }

  setSessionToken(key, token) {
    if (!key || !token) {
      this.sessionAuth = null;
      activeSessionEndpointKey = null;
    } else {
      this.sessionAuth = { key, token };
      activeSessionEndpointKey = key;
    }
  }

  releaseSettingsInputs() {
    if (!this.settingsInputs) return;
    try { this.settingsInputs.url.release(); } catch {}
    try { this.settingsInputs.apiPath.release(); } catch {}
    try { this.settingsInputs.token.release(); } catch {}
    try { this.settingsInputs.focus.release(); } catch {}
    this.settingsInputs = null;
    this.settingsState = null;
  }

  closeSettingsOverlay() {
    this.settingsLoadId += 1;
    this.releaseSettingsInputs();
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  shouldPoll(now = Date.now()) {
    if (props()?.overlay) return false;
    if (window()?.visible === false) return false;
    if (sidebarHidden()) return false;
    if (this.authRequired) return false;
    if (!this.config?.baseUrl) return false;
    if (now < this.backoffUntil) return false;
    return true;
  }

  async loadConfig() {
    try {
      const raw = await readTextFile(`${appHome()}/mods/router-quota/config.local.json`);
      if (raw === null) return null;
      const parsed = JSON.parse(raw);
      return normalizeRouterConfig(parsed);
    } catch {
      return null;
    }
  }

  applyConfigUpdate(nextConfig) {
    const prevKey = endpointKey(this.config);
    const nextKey = endpointKey(nextConfig);
    if (prevKey !== nextKey) {
      // Drop any token or LAN cookie bound to the previous endpoint; never resurrect across destination changes.
      this.setSessionToken(null, null);
      this.clearLanSession();
      const reset = resetStateForDestinationChange(
        {
          endpointKey: prevKey,
          hasToken: false,
          generation: this.generation,
          snapshot: this.snapshot,
          cooldownMs: this.cooldownMs,
          backoffUntil: this.backoffUntil,
          error: this.error,
          authRequired: this.authRequired,
          authStatus: this.authStatus,
        },
        nextConfig,
        false,
      );
      this.generation = reset.state.generation;
      this.snapshot = reset.state.snapshot;
      this.cooldownMs = reset.state.cooldownMs;
      this.backoffUntil = reset.state.backoffUntil;
      this.error = reset.state.error;
      this.authRequired = reset.state.authRequired;
      this.authStatus = reset.state.authStatus;
    }
    this.config = nextConfig;
  }

  applySettingsHandoff(handoff) {
    const prevKey = endpointKey(this.config);
    const prevToken = this.getSessionToken(prevKey);
    const nextKey = handoff.endpointKey;

    let nextToken = null;
    if (handoff.tokenAction === "clear") {
      nextToken = null;
    } else if (handoff.tokenAction === "set") {
      nextToken = handoff.token;
    } else if (nextKey === prevKey) {
      nextToken = prevToken;
    }
    if (nextToken && !handoff.config.baseUrl.startsWith("https://")) {
      nextToken = null;
    }

    this.setSessionToken(nextKey, nextToken);

    if (nextKey !== prevKey || nextToken !== prevToken) {
      this.clearLanSession();
      this.generation += 1;
      this.snapshot = null;
      this.cooldownMs = 0;
      this.backoffUntil = 0;
      this.error = null;
      this.authRequired = false;
      this.authStatus = null;
    }
    this.config = handoff.config;
    this.configLoaded = true;
  }

  loadAndRefresh(cx) {
    cx.spawn(async (cx) => {
      const next = await this.loadConfig();
      this.applyConfigUpdate(next);
      this.configLoaded = true;
      cx.notify();
      if (this.config?.baseUrl) {
        this.refresh(cx, { manual: false });
      }
    });
  }

  refresh(cx, { manual = false } = {}) {
    if (props()?.overlay) return;
    if (this.inFlight) {
      if (manual) this.pendingRefresh = { manual: true };
      return;
    }
    const now = Date.now();
    if (!manual && this.authRequired) return;
    if (now < this.backoffUntil) {
      cx.notify();
      return;
    }

    let gen = ++this.generation;
    this.inFlight = true;
    this.loading = true;
    this.lastRefreshStartedAt = now;
    if (manual) {
      this.authRequired = false;
      this.authStatus = null;
      this.error = null;
    }
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        if (!this.configLoaded || manual) {
          const loaded = await this.loadConfig();
          if (gen !== this.generation) return;
          this.applyConfigUpdate(loaded);
          gen = this.generation;
          this.configLoaded = true;
        }
        if (gen !== this.generation) return;

        if (!this.config?.baseUrl) {
          this.snapshot = null;
          this.error = null;
          this.authRequired = false;
          this.authStatus = null;
          return;
        }

        const destKey = endpointKey(this.config);
        const sessionToken = this.getSessionToken(destKey);
        const lanClient = !sessionToken && this.lanSession && this.lanSession.key === destKey
          ? this.lanSession.client
          : null;

        const get = lanClient
          ? (path) => lanClient.get(path, { sleepFn: (ms) => cx.sleep(ms) })
          : createRouterGet({
              baseUrl: this.config.baseUrl,
              apiPath: this.config.apiPath ?? "/api",
              apiToken: sessionToken,
              exec,
              fetchFn: globalThis.fetch,
              timeoutMs: 8000,
            });
        const next = await readQuota(get, this.snapshot, Date.now());
        if (
          gen !== this.generation
          || endpointKey(this.config) !== destKey
          || this.getSessionToken(destKey) !== sessionToken
          || (this.lanSession?.client ?? null) !== (lanClient ?? null)
        ) {
          return;
        }

        this.snapshot = next;
        this.error = null;
        this.authRequired = false;
        this.authStatus = null;
        this.cooldownMs = 0;
        this.backoffUntil = 0;
      } catch (err) {
        if (gen !== this.generation) return;
        // Metadata/visibility/auth/transport failure clears any previous visible snapshot.
        this.snapshot = null;
        const status = err?.status;
        if (status === 401 || status === 403 || /\b(401|403)\b/.test(String(err?.message ?? ""))) {
          this.clearLanSession();
          this.authRequired = true;
          this.authStatus = status === 403 ? 403 : 401;
          this.error = `HTTP ${this.authStatus}: Requires authorized quota endpoint. Browser sign-in alone does not authorize Herdr.`;
        } else if (status === 429 || /\b429\b/.test(String(err?.message ?? ""))) {
          this.cooldownMs = Math.min(
            MAX_429_COOLDOWN_MS,
            this.cooldownMs ? this.cooldownMs * 2 : MIN_429_COOLDOWN_MS,
          );
          this.backoffUntil = Date.now() + this.cooldownMs;
          this.error = `Rate limited (429). Cooldown ${Math.ceil(this.cooldownMs / 1000)}s.`;
        } else {
          this.error = String(err?.message || err || "Failed to read 9Router quota");
        }
      } finally {
        // Always release single-flight state even when invalidated by a newer generation.
        this.inFlight = false;
        this.loading = false;
        const queued = this.pendingRefresh;
        this.pendingRefresh = null;
        cx.notify();
        if (queued && !props()?.overlay) {
          this.refresh(cx, queued);
        }
      }
    });
  }

  openSettings() {
    if (checking() || props()?.overlay) return;
    pendingSettingsHandoff = null;
    openOverlay({
      mod: "router-quota",
      kind: "dialog",
      width: 460,
      height: 440,
      props: { mode: "settings" },
    });
  }

  openLogin() {
    if (checking() || props()?.overlay) return;
    if (!isPrivateLanHttpUrl(this.config?.baseUrl)) return;
    pendingLoginHandoff = null;
    openOverlay({
      mod: "router-quota",
      kind: "dialog",
      width: 420,
      height: 300,
      props: {
        mode: "login",
        baseUrl: this.config.baseUrl,
        apiPath: this.config.apiPath ?? "/api",
      },
    });
  }

  submitLogin(cx) {
    if (
      !this.isLoginOverlay
      || !this.loginInput
      || !this.loginTarget
      || !this.loginState
      || this.loginState.submitting
    ) {
      return;
    }

    const pw = this.loginInput.value();
    // Erase input immediately on submit; never store password on view or in logs/errors.
    this.loginInput.set_value("");
    if (!pw) {
      this.loginState.error = "Password is required.";
      cx.notify();
      return;
    }

    const attemptId = ++this.loginAttemptId;
    this.loginState.submitting = true;
    this.loginState.error = null;
    cx.notify();

    const target = this.loginTarget;
    cx.spawn(async (cx) => {
      try {
        const client = lanHttp({
          connect,
          baseUrl: target.baseUrl,
          apiPath: target.apiPath,
          timeoutMs: 8000,
        });
        await client.login(pw, { sleepFn: (ms) => cx.sleep(ms) });
        if (!this.loginState || this.loginAttemptId !== attemptId) {
          client.clearCookie();
          return;
        }
        pendingLoginHandoff = {
          endpointKey: endpointKey(target),
          client,
        };
        this.closeLoginOverlay();
        run("router-quota.apply-login");
      } catch (err) {
        if (!this.loginState || this.loginAttemptId !== attemptId) return;
        this.loginState.submitting = false;
        const status = err?.status;
        if (status === 401 || status === 403) {
          this.loginState.error = `Authentication rejected (HTTP ${status}). Check password and try again.`;
        } else if (status === 429) {
          this.loginState.error = "Rate limited (HTTP 429). Wait before retrying.";
        } else if (status >= 300 && status < 400) {
          this.loginState.error = `Redirect blocked (HTTP ${status}).`;
        } else {
          this.loginState.error = "LAN login failed. Check router reachability and try again.";
        }
        cx.notify();
      }
    });
  }

  renderLoginDialog() {
    const t = theme();
    const input = this.loginInput;
    const state = this.loginState ?? { submitting: false, error: null };
    if (!input) return div();

    const destination = this.loginTarget
      ? `${this.loginTarget.baseUrl}${this.loginTarget.apiPath}/auth/login`
      : "Unavailable";

    return v_flex()
      .id("quota-login-dialog")
      .track_focus(this.loginFocus)
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.closeLoginOverlay();
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(14).font_semibold().child("9Router LAN Login"))
          .child(
            Button.new("quota-login-close")
              .px(6)
              .py(2)
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .accessibility_label("Close login")
              .on_click(() => this.closeLoginOverlay())
              .child("✕"),
          ),
      )
      .child(
        v_flex()
          .gap(4)
          .p(8)
          .rounded(6)
          .bg(t.surface)
          .border_1()
          .border_color(t.blocked)
          .child(div().text_size(11).font_semibold().text_color(t.blocked).child("Plaintext LAN HTTP warning"))
          .child(div().text_size(10.5).text_color(t.muted).child("Your password and auth_token cookie are sent unencrypted over this private LAN connection."))
          .child(div().truncate().text_size(10.5).text_color(t.dim).child(`Destination: ${destination}`)),
      )
      .child(
        v_flex()
          .gap(4)
          .child(div().text_size(11.5).font_medium().child("Password"))
          .child(
            Input.new(input)
              .h(32)
              .px(10)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_color(t.foreground),
          )
          .child(div().text_size(10.5).text_color(t.dim).child("Session cookie stays in memory only; cleared on logout, 401/403, endpoint change, or reload.")),
      )
      .when(Boolean(state.error), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(state.error)),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .pt(4)
          .justify_end()
          .gap(8)
          .child(
            Button.new("quota-login-cancel")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(t.raised)
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .accessibility_label("Cancel login")
              .on_click(() => this.closeLoginOverlay())
              .child("Cancel"),
          )
          .child(
            Button.new("quota-login-submit")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .font_medium()
              .disabled(!this.loginTarget || state.submitting)
              .accessibility_label("Sign in to 9Router LAN")
              .on_click((_e, cx) => this.submitLogin(cx))
              .child(state.submitting ? "Signing in…" : "Login"),
          ),
      );
  }

  saveSettings(cx) {
    if (
      !this.isSettingsOverlay
      || !this.settingsInputs
      || !this.settingsState
      || !this.settingsState.ready
      || this.settingsState.saving
    ) {
      return;
    }

    const rawUrl = this.settingsInputs.url.value();
    const rawApiPath = this.settingsInputs.apiPath.value();
    const rawToken = this.settingsInputs.token.value();
    const clearToken = this.settingsState.clearToken;
    const expectedRaw = this.settingsState.expectedRaw;
    const loadId = this.settingsLoadId;

    let nextConfig;
    let enteredToken = null;
    try {
      nextConfig = normalizeRouterConfig({
        baseUrl: rawUrl,
        apiPath: rawApiPath === "" ? undefined : rawApiPath,
        refreshSeconds: this.settingsState.diskRefreshSeconds ?? 60,
        ...(rawToken !== "" ? { apiToken: rawToken } : {}),
      });
      if (rawToken !== "") {
        enteredToken = validateApiToken(rawToken, nextConfig.baseUrl);
      }
    } catch (err) {
      this.settingsState.error = String(err?.message || err || "Invalid 9Router settings");
      cx.notify();
      return;
    }

    this.settingsState.saving = true;
    this.settingsState.error = null;
    cx.notify();

    const persisted = {
      baseUrl: nextConfig.baseUrl,
      apiPath: nextConfig.apiPath ?? "/api",
      refreshSeconds: nextConfig.refreshSeconds,
    };
    const nextRaw = `${JSON.stringify(persisted, null, 2)}\n`;
    const configPath = `${appHome()}/mods/router-quota/config.local.json`;

    cx.spawn(async (cx) => {
      try {
        await writeTextFile(configPath, nextRaw, expectedRaw);
        if (this.settingsLoadId !== loadId) return;

        pendingSettingsHandoff = {
          config: nextConfig,
          endpointKey: endpointKey(nextConfig),
          tokenAction: clearToken ? "clear" : enteredToken !== null ? "set" : "keep",
          token: enteredToken,
        };
        this.closeSettingsOverlay();
        run("router-quota.apply-settings");
      } catch {
        if (this.settingsLoadId === loadId && this.settingsState) {
          this.settingsState.saving = false;
          this.settingsState.error = "Config changed on disk since Settings opened. Cancel and reopen Settings.";
          cx.notify();
        }
      }
    });
  }

  renderSettingsDialog() {
    const t = theme();
    const inputs = this.settingsInputs;
    const state = this.settingsState ?? { ready: false, error: null, saving: false, clearToken: false };
    if (!inputs) return div();

    let draftKey = "";
    try {
      const cfg = normalizeRouterConfig({
        baseUrl: inputs.url.value(),
        apiPath: inputs.apiPath.value() === "" ? undefined : inputs.apiPath.value(),
      });
      draftKey = endpointKey(cfg);
    } catch {}

    const activeTokenKey = activeSessionEndpointKey ?? "";
    const sameEndpointHasToken = Boolean(draftKey && activeTokenKey && draftKey === activeTokenKey);
    const tokenHint = !state.ready
      ? "Loading current config snapshot…"
      : state.clearToken
        ? "Session token will be cleared on Save."
        : sameEndpointHasToken
          ? "Token active for this endpoint in memory (leave blank to keep, or enter new)."
          : "Optional HTTPS Bearer token held in memory only; never saved to config.local.json.";

    return v_flex()
      .id("quota-settings-dialog")
      .track_focus(inputs.focus)
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.closeSettingsOverlay();
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(14).font_semibold().child("9Router Quota Settings"))
          .child(
            Button.new("quota-settings-close")
              .px(6)
              .py(2)
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .accessibility_label("Close settings")
              .on_click(() => this.closeSettingsOverlay())
              .child("✕"),
          ),
      )
      .child(
        v_flex()
          .gap(4)
          .child(div().text_size(11.5).font_medium().child("Base URL"))
          .child(
            Input.new(inputs.url)
              .h(32)
              .px(10)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_color(t.foreground),
          )
          .child(div().text_size(10.5).text_color(t.dim).child("http/https origin with optional safe reverse-proxy prefix.")),
      )
      .child(
        v_flex()
          .gap(4)
          .child(div().text_size(11.5).font_medium().child("API Path Prefix"))
          .child(
            Input.new(inputs.apiPath)
              .h(32)
              .px(10)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_color(t.foreground),
          )
          .child(div().text_size(10.5).text_color(t.dim).child("Default /api. Fixed /settings, /providers/client, and /usage/{id} suffixes.")),
      )
      .child(
        v_flex()
          .gap(4)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .child(div().text_size(11.5).font_medium().child("Session API Token (optional, HTTPS only)"))
              .when(sameEndpointHasToken && !state.clearToken, (el) =>
                el.child(
                  Button.new("quota-settings-clear-token")
                    .px(6)
                    .py(2)
                    .rounded(4)
                    .text_size(10.5)
                    .text_color(t.blocked)
                    .hover((s) => s.bg(t.hover))
                    .accessibility_label("Clear session token")
                    .on_click((_e, cx) => {
                      this.settingsState.clearToken = true;
                      inputs.token.set_value("");
                      cx.notify();
                    })
                    .child("Clear token"),
                ),
              ),
          )
          .child(
            Input.new(inputs.token)
              .h(32)
              .px(10)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_color(t.foreground),
          )
          .child(
            div()
              .text_size(10.5)
              .text_color(state.clearToken ? t.blocked : t.dim)
              .child(tokenHint),
          ),
      )
      .when(Boolean(state.error), (el) =>
        el.child(div().text_size(11).text_color(t.blocked).child(state.error)),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .pt(4)
          .justify_end()
          .gap(8)
          .child(
            Button.new("quota-settings-cancel")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(t.raised)
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .accessibility_label("Cancel settings")
              .on_click(() => this.closeSettingsOverlay())
              .child("Cancel"),
          )
          .child(
            Button.new("quota-settings-save")
              .h(28)
              .px(12)
              .rounded(6)
              .flex()
              .items_center()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .font_medium()
              .disabled(!state.ready || state.saving)
              .accessibility_label("Save 9Router settings")
              .on_click((_e, cx) => this.saveSettings(cx))
              .child(state.saving ? "Saving…" : "Save"),
          ),
      );
  }

  toneColor(t, tone) {
    if (tone === "normal") return t.ansi2 ?? t.done;
    if (tone === "warning") return t.ansi3 ?? t.blocked;
    if (tone === "low" || tone === "exhausted") return t.ansi1 ?? t.blocked;
    return t.dim;
  }

  groupByConnection(snapshot) {
    const groups = new Map();
    for (const conn of snapshot?.connections ?? []) {
      groups.set(conn.id, { conn, rows: [] });
    }
    for (const row of snapshot?.rows ?? []) {
      if (!groups.has(row.connectionId)) continue;
      groups.get(row.connectionId).rows.push(row);
    }
    return [...groups.values()];
  }

  renderBody(t, now) {
    if (!this.configLoaded) {
      return div().p(8).text_size(11.5).text_color(t.dim).child("Loading 9Router config…");
    }

    if (!this.config?.baseUrl) {
      return v_flex()
        .p(8)
        .gap(6)
        .child(div().text_size(11.5).font_medium().text_color(t.foreground).child("Connect 9Router"))
        .child(div().text_size(11).text_color(t.dim).child("Configure a 9Router URL in Settings or config.local.json (GET only, no persisted tokens)."))
        .when(!props()?.overlay, (el) =>
          el.child(
            h_flex().child(
              Button.new("quota-connect-settings")
                .h(22)
                .px(8)
                .rounded(5)
                .flex()
                .items_center()
                .bg(t.raised)
                .text_color(t.foreground)
                .hover((s) => s.bg(t.hover))
                .text_size(11)
                .accessibility_label("Open 9Router settings")
                .on_click(() => this.openSettings())
                .child("Settings"),
            ),
          ),
        );
    }

    if (this.authRequired) {
      const code = this.authStatus ?? 401;
      const canLanLogin = isPrivateLanHttpUrl(this.config?.baseUrl);
      return v_flex()
        .p(8)
        .gap(5)
        .rounded(6)
        .bg(t.surface)
        .border_1()
        .border_color(t.blocked)
        .child(div().text_size(11.5).font_semibold().text_color(t.blocked).child("Quota access required"))
        .child(div().text_size(10.5).text_color(t.muted).child(`HTTP ${code}: Requires authorized quota endpoint. Browser sign-in alone does not authorize Herdr.`))
        .child(
          h_flex()
            .pt(2)
            .gap(6)
            .when(!props()?.overlay, (el) =>
              el.when(canLanLogin, (row) =>
                row.child(
                  Button.new("quota-auth-login")
                    .h(22)
                    .px(8)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(11)
                    .font_medium()
                    .accessibility_label("Login to 9Router LAN")
                    .on_click(() => this.openLogin())
                    .child("Login"),
                ),
              ).child(
                Button.new("quota-auth-retry")
                  .h(22)
                  .px(8)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .text_size(11)
                  .accessibility_label("Retry 9Router quota")
                  .on_click((_e, cx) => this.refresh(cx, { manual: true }))
                  .child(this.loading ? "Retrying…" : "Retry"),
              ).child(
                Button.new("quota-auth-settings")
                  .h(22)
                  .px(8)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .text_size(11)
                  .accessibility_label("Open 9Router settings")
                  .on_click(() => this.openSettings())
                  .child("Settings"),
              ),
            ),
        );
    }

    if (this.error && !this.snapshot) {
      return v_flex()
        .p(8)
        .gap(5)
        .child(div().text_size(11.5).font_medium().text_color(t.blocked).child("Cannot verify enabled trackers"))
        .child(div().text_size(10.5).text_color(t.dim).child(this.error))
        .when(!props()?.overlay, (el) =>
          el.child(
            h_flex().child(
              Button.new("quota-error-settings")
                .h(22)
                .px(8)
                .rounded(5)
                .flex()
                .items_center()
                .bg(t.raised)
                .text_color(t.foreground)
                .hover((s) => s.bg(t.hover))
                .text_size(11)
                .accessibility_label("Open 9Router settings")
                .on_click(() => this.openSettings())
                .child("Settings"),
            ),
          ),
        );
    }

    if (!this.snapshot) {
      return div().p(8).text_size(11.5).text_color(t.dim).child(this.loading ? "Loading quota…" : "No quota loaded");
    }

    const groups = this.groupByConnection(this.snapshot);
    if (groups.length === 0) {
      return div().p(8).text_size(11.5).text_color(t.dim).child("No active quota trackers");
    }

    const unsupportedSet = new Set(this.snapshot.unsupportedConnections ?? []);
    const staleSet = new Set(this.snapshot.staleConnections ?? []);

    return v_flex()
      .gap(6)
      .children(
        groups.map(({ conn, rows }) => {
          const collapsed = this.collapsed.has(conn.id);
          const unsupported = unsupportedSet.has(conn.id);
          const stale = staleSet.has(conn.id);
          return v_flex()
            .id(`quota-group-${conn.id}`)
            .gap(4)
            .child(
              Button.new(`quota-toggle-${conn.id}`)
                .w_full()
                .h(22)
                .px(4)
                .rounded(5)
                .flex()
                .items_center()
                .justify_between()
                .hover((s) => s.bg(t.hover))
                .accessibility_label(`Toggle ${conn.provider} ${conn.label}`)
                .on_click((_e, cx) => {
                  if (this.collapsed.has(conn.id)) this.collapsed.delete(conn.id);
                  else this.collapsed.add(conn.id);
                  cx.notify();
                })
                .child(
                  h_flex()
                    .min_w(0)
                    .gap(5)
                    .items_center()
                    .child(div().text_size(10).text_color(t.dim).child(collapsed ? "▸" : "▾"))
                    .child(div().truncate().text_size(11.5).font_medium().text_color(t.foreground).child(`${conn.provider} / ${conn.label}`)),
                )
                .when(stale, (el) => el.child(div().flex_none().text_size(10).text_color(t.blocked).child("Stale"))),
            )
            .when(!collapsed && unsupported && rows.length === 0, (el) =>
              el.child(div().pl(14).text_size(10.5).text_color(t.dim).child("Unsupported quota format")),
            )
            .when(!collapsed && !unsupported && rows.length === 0, (el) =>
              el.child(div().pl(14).text_size(10.5).text_color(t.dim).child("No visible quota windows")),
            )
            .when(!collapsed, (el) =>
              el.children(
                rows.map((row) => {
                  if (row.unsupported) {
                    return h_flex()
                      .pl(14)
                      .pr(4)
                      .justify_between()
                      .child(div().text_size(10.5).text_color(t.muted).child(row.label))
                      .child(div().text_size(10.5).text_color(t.dim).child("Unsupported quota format"));
                  }
                  const pct = row.remainingPercent;
                  const tone = quotaTone(pct);
                  const barColor = this.toneColor(t, tone);
                  const rel = formatRelativeDuration(row.resetAt, now);
                  const resetPrefix = row.recurring ? "Resets in" : "Expires in";
                  const valueLabel = row.unlimited
                    ? "Unlimited"
                    : pct !== null
                      ? `${pct}%`
                      : row.remainingValue !== null && row.unit
                        ? `${row.remainingValue} ${row.unit}`
                        : "—";
                  return v_flex()
                    .id(`quota-row-${conn.id}-${row.key}`)
                    .pl(14)
                    .pr(4)
                    .gap(2)
                    .child(
                      h_flex()
                        .items_center()
                        .justify_between()
                        .gap(6)
                        .child(div().truncate().text_size(11).text_color(t.muted).child(row.label))
                        .child(div().flex_none().text_size(11).font_medium().text_color(pct !== null ? barColor : t.foreground).child(valueLabel)),
                    )
                    .when(pct !== null, (el) =>
                      el.child(
                        div()
                          .w_full()
                          .h(4)
                          .rounded(2)
                          .bg(t.raised)
                          .overflow_hidden()
                          .child(div().h_full().w(`${Math.max(0, Math.min(100, pct))}%`).bg(barColor)),
                      ),
                    )
                    .when(Boolean(rel), (el) =>
                      el.child(div().text_size(10).text_color(t.dim).child(`${resetPrefix} ${rel}`)),
                    );
                }),
              ),
            );
        }),
      );
  }

  render() {
    if (this.isSettingsOverlay) {
      return this.renderSettingsDialog();
    }
    if (this.isLoginOverlay) {
      return this.renderLoginDialog();
    }

    const t = theme();
    const now = Date.now();
    const inCooldown = now < this.backoffUntil;

    if (this.isReadOnlyOverlay) {
      return v_flex()
        .id("quota-overlay")
        .size_full()
        .p(10)
        .gap(6)
        .bg(t.popover)
        .text_color(t.foreground)
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .child(div().font_semibold().text_size(12.5).child("9Router Quota"))
            .child(
              Button.new("quota-overlay-close")
                .px(6)
                .py(2)
                .rounded(4)
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .accessibility_label("Close quota popup")
                .on_click(() => closeOverlay(props().overlay))
                .child("✕"),
            ),
        )
        .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().child(this.renderBody(t, now)));
    }

    if (isRailMode()) {
      const badgeColor = this.authRequired || this.error ? t.blocked : this.snapshot ? t.ansi2 ?? t.done : t.dim;
      return v_flex()
        .id("quota-rail")
        .size_full()
        .items_center()
        .justify_center()
        .gap(2)
        .child(
          h_flex()
            .items_center()
            .gap(2)
            .child(
              Button.new("quota-rail-open")
                .size(22)
                .rounded(5)
                .flex()
                .items_center()
                .justify_center()
                .hover((s) => s.bg(t.hover))
                .accessibility_label("9Router quota")
                .tooltip(this.authRequired ? `9Router: Quota access required (HTTP ${this.authStatus ?? 401})` : "9Router quota")
                .on_click(() =>
                  openOverlay({
                    mod: "router-quota",
                    kind: "popup",
                    width: 280,
                    height: 260,
                    props: { snapshot: this.snapshot },
                  }),
                )
                .child(div().text_size(10.5).font_semibold().text_color(badgeColor).child(this.authRequired ? "!" : "9R")),
            )
            .child(
              Button.new("quota-rail-settings")
                .size(16)
                .rounded(4)
                .flex()
                .items_center()
                .justify_center()
                .text_size(10)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .accessibility_label("9Router settings")
                .tooltip("9Router settings")
                .on_click(() => this.openSettings())
                .child("⚙"),
            ),
        );
    }

    const activeCount = this.snapshot?.connections?.length ?? 0;
    const hasLanSession = Boolean(this.lanSession && this.lanSession.key === endpointKey(this.config));
    const updatedText = this.authRequired
      ? "Auth required"
      : inCooldown
        ? `Cooldown ${Math.ceil((this.backoffUntil - now) / 1000)}s`
        : this.loading
          ? "Updating…"
          : this.snapshot
            ? `Updated ${formatUpdatedAge(this.snapshot.fetchedAt, now)}`
            : "Idle";

    return v_flex()
      .id("router-quota")
      .track_focus(this.focus)
      .size_full()
      .min_h(0)
      .px(8)
      .py(6)
      .gap(4)
      .border_t(1)
      .border_color(t.border)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(4)
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .child(div().text_size(12).font_semibold().child("9Router"))
              .when(activeCount > 0, (el) =>
                el.child(div().px(4).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(String(activeCount))),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(3)
              .when(hasLanSession, (el) =>
                el.child(
                  Button.new("quota-logout")
                    .h(20)
                    .px(5)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .text_size(10.5)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .focus((s) => s.border_1().border_color(t.accent))
                    .accessibility_label("Logout 9Router LAN session")
                    .tooltip("End in-memory LAN session")
                    .on_click((_e, cx) => this.logoutLanSession(cx))
                    .child("Logout"),
                ),
              )
              .child(
                Button.new("quota-settings")
                  .h(20)
                  .px(5)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .text_size(10.5)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .focus((s) => s.border_1().border_color(t.accent))
                  .accessibility_label("9Router settings")
                  .tooltip("Configure 9Router URL & session token")
                  .on_click(() => this.openSettings())
                  .child("Settings"),
              )
              .child(
                Button.new("quota-refresh")
                  .h(20)
                  .px(6)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .text_size(10.5)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .focus((s) => s.border_1().border_color(t.accent))
                  .disabled(this.inFlight || !this.config?.baseUrl || inCooldown)
                  .accessibility_label("Refresh 9Router quota")
                  .tooltip("Refresh quota")
                  .on_click((_e, cx) => this.refresh(cx, { manual: true }))
                  .child(this.loading ? "…" : "Refresh"),
              ),
          ),
      )
      .child(
        v_flex()
          .id("quota-scroll")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .child(this.renderBody(t, now)),
      )
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .child(div().text_size(10).text_color(t.dim).child(updatedText))
          .when(Boolean(this.config?.baseUrl), (el) =>
            el.child(div().truncate().text_size(10).text_color(t.dim).child(this.config.baseUrl.replace(/^https?:\/\//, ""))),
          ),
      );
  }
}
