// ==UserScript==
// @name         KeeWebX Connect for Sites (Beta)
// @namespace    https://beta.keewebx.app/connect/sites/
// @version      0.1.0-beta.4
// @description  Choose one approved login on an HTTPS sign-in page. Firefox and Violentmonkey preview.
// @match        https://*/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM_info
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @downloadURL  none
// @updateURL    none
// ==/UserScript==
(() => {
  // extensions/connect/client/autofill/form-fill.ts
  function isVisible(el) {
    return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  }
  function findLoginInput() {
    const pass = [...document.querySelectorAll("input[type=password]")].find(isVisible);
    if (!pass) {
      return;
    }
    const inputs = [
      ...pass.form ? pass.form.querySelectorAll("input") : document.querySelectorAll("input")
    ];
    for (let ix = inputs.indexOf(pass) - 1;ix >= 0; ix--) {
      const candidate = inputs[ix];
      if (["text", "email", "tel", ""].includes(candidate.type) && isVisible(candidate)) {
        return candidate;
      }
    }
    return pass;
  }
  function setInputText(input, text, includeEventData = true) {
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (nativeValueSetter) {
      nativeValueSetter.call(input, text);
    } else {
      input.value = text;
    }
    input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: includeEventData ? text : null, bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function getNextFormPasswordInput(input) {
    if (!input.form) {
      const inputs = [...document.querySelectorAll("input")];
      if (!inputs.includes(input)) {
        return;
      }
      for (let ix = inputs.indexOf(input) + 1;ix < inputs.length; ix++) {
        const nextInput = inputs[ix];
        if (nextInput.form) {
          return;
        }
        switch (nextInput.type) {
          case "password":
            return nextInput;
          case "checkbox":
          case "hidden":
            continue;
          default:
            return;
        }
      }
      return;
    }
    let found = false;
    for (const element of input.form.elements) {
      if (found) {
        if (element.tagName === "INPUT") {
          const inputEl = element;
          if (inputEl.type === "password") {
            return inputEl;
          }
        }
      }
      if (element === input) {
        found = true;
      }
    }
    return;
  }
  // extensions/connect/client/autofill/form-targets.ts
  function eligible(input) {
    return input instanceof HTMLInputElement && input.ownerDocument === document && input.isConnected && !input.matches(":disabled") && !input.readOnly && !input.closest('[inert],[aria-hidden="true"]') && isVisible(input) && ["password", "text", "email", "tel"].includes(input.type) && !/(?:^|\s)(?:new-password|one-time-code)(?:\s|$)/i.test(input.autocomplete);
  }
  function targets(anchor) {
    const input = eligible(anchor) ? anchor : findLoginInput();
    if (!eligible(input))
      throw new Error("Click a username or password field on this website first.");
    let user;
    let password;
    if (input.type === "password") {
      password = input;
      const fields = [...input.form ? input.form.querySelectorAll("input") : document.querySelectorAll("input")];
      user = fields.slice(0, fields.indexOf(input)).reverse().find((field) => eligible(field) && field.type !== "password");
    } else {
      user = input;
      const next = getNextFormPasswordInput(input);
      if (next && !eligible(next))
        throw new Error("The password field in this form cannot be filled.");
      password = next;
      if (!password && input.type !== "email" && !/(?:^|\s)username(?:\s|$)/i.test(input.autocomplete)) {
        throw new Error("No login password field was found. Click the correct login field first.");
      }
    }
    return { href: location.href, user, password, userForm: user?.form, passwordForm: password?.form, userType: user?.type, passwordType: password?.type };
  }
  function assertTargets(target) {
    if (location.href !== target.href || target.user && (!eligible(target.user) || target.user.form !== target.userForm || target.user.type !== target.userType) || target.password && (!eligible(target.password) || target.password.form !== target.passwordForm || target.password.type !== target.passwordType)) {
      throw new Error("The login page or form changed. Select an account again.");
    }
  }
  function fill(target, values, assertLive = () => {}, { includeEventData = true } = {}) {
    if (target.user && typeof values.user !== "string")
      throw new Error("KeeWebX did not return a username.");
    if (target.password && typeof values.password !== "string")
      throw new Error("KeeWebX did not return a password.");
    assertLive();
    assertTargets(target);
    if (target.user && typeof values.user === "string")
      setInputText(target.user, values.user, includeEventData);
    assertLive();
    assertTargets(target);
    if (target.password) {
      setInputText(target.password, values.password, includeEventData);
    }
  }
  // extensions/connect/client/userscript/mesh/launcher-position.ts
  var size = 44;
  var clamp = (value) => Math.min(1, Math.max(0, value));
  function axis(start, length) {
    const room = Math.max(0, length - size);
    const inset = Math.min(8, room / 2);
    const travel = room - 2 * inset;
    return {
      pixel: (fraction) => start + (fraction === undefined ? Math.max(inset, room - 20) : inset + travel * fraction),
      fraction: (pixel) => travel ? clamp((pixel - start - inset) / travel) : 0.5
    };
  }
  function viewport() {
    const view = window.visualViewport;
    return {
      x: axis(view?.offsetLeft ?? 0, view?.width || window.innerWidth),
      y: axis(view?.offsetTop ?? 0, view?.height || window.innerHeight)
    };
  }
  function valid(value) {
    const point = value;
    return !!point && clamp(point.x) === point.x && clamp(point.y) === point.y;
  }
  async function preferenceKey() {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(location.origin));
    return "kwx-launcher-" + btoa(String.fromCharCode(...new Uint8Array(digest)));
  }

  class LauncherPosition {
    button;
    preferences;
    saved;
    drag;
    dragged = false;
    changed = false;
    key = preferenceKey();
    constructor(button, preferences) {
      this.button = button;
      this.preferences = preferences;
      button.style.width = button.style.height = size + "px";
      button.addEventListener("pointerdown", this.start);
      button.addEventListener("pointermove", this.move);
      button.addEventListener("pointerup", this.end);
      button.addEventListener("pointercancel", this.end);
      button.addEventListener("lostpointercapture", this.end);
      button.addEventListener("keydown", (event) => {
        if (!event.isTrusted || event.key !== "Home" || this.drag)
          return;
        event.preventDefault();
        this.save(undefined);
      });
      window.addEventListener("resize", this.layout);
      window.visualViewport?.addEventListener("resize", this.layout);
      window.visualViewport?.addEventListener("scroll", this.layout);
      this.layout();
      this.key.then((key) => preferences.getValue(key)).then((value) => {
        if (!this.changed && valid(value)) {
          this.saved = value;
          if (!this.drag)
            this.layout();
        }
      }).catch(() => {});
    }
    suppressClick(event) {
      return this.dragged && event.detail > 0;
    }
    layout = () => {
      const { x, y } = viewport();
      this.button.style.left = x.pixel(this.saved?.x) + "px";
      this.button.style.top = y.pixel(this.saved?.y) + "px";
    };
    start = (event) => {
      if (!event.isTrusted || !event.isPrimary || event.button !== 0 || this.drag)
        return;
      this.dragged = false;
      const { left, top: top2 } = this.button.getBoundingClientRect();
      this.button.setPointerCapture(event.pointerId);
      this.drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left, top: top2 };
    };
    move = (event) => {
      const drag = this.drag;
      if (!event.isTrusted || !drag || event.pointerId !== drag.pointer)
        return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!this.dragged && Math.hypot(dx, dy) < 6)
        return;
      this.dragged = true;
      const { x, y } = viewport();
      const point = { x: x.fraction(drag.left + dx), y: y.fraction(drag.top + dy) };
      this.button.style.cursor = "grabbing";
      this.button.style.left = x.pixel(point.x) + "px";
      this.button.style.top = y.pixel(point.y) + "px";
      return point;
    };
    end = (event) => {
      if (!event.isTrusted || event.pointerId !== this.drag?.pointer)
        return;
      const point = event.type === "pointerup" ? this.move(event) : undefined;
      this.drag = undefined;
      this.button.style.cursor = "pointer";
      if (point)
        this.save(point);
      else
        this.layout();
    };
    save(point) {
      this.changed = true;
      this.saved = point;
      this.layout();
      this.key.then((key) => point ? this.preferences.setValue(key, point) : this.preferences.deleteValue(key)).catch(() => {});
    }
  }

  // extensions/connect/client/userscript/mesh/safe-form.ts
  function checkSubmitters(form) {
    for (const control of document.querySelectorAll("[formaction],[formmethod],[formtarget],[formenctype]")) {
      if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && control.form === form) {
        throw Error("Submit destination changed");
      }
    }
  }
  function exposed(input) {
    const rect = input.getBoundingClientRect();
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const top2 = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    if (right - left < Math.max(8, rect.width / 2) || bottom - top2 < Math.max(8, rect.height / 2))
      return false;
    let opacity = 1;
    for (let node = input;node; node = node.parentElement) {
      const style = getComputedStyle(node);
      opacity *= Number(style.opacity);
      if (node.hidden || style.visibility !== "visible" || opacity < 0.1 || style.filter.includes("opacity("))
        return false;
    }
    return [0.25, 0.5, 0.75].every((x) => document.elementFromPoint(left + (right - left) * x, (top2 + bottom) / 2) === input);
  }
  var destinations = new WeakMap;
  function siteForm(target, page, user = "", password = "") {
    assertTargets(target);
    const { user: account, password: secret, userForm: form } = target;
    const url = new URL(page);
    if (window !== window.top || !window.isSecureContext || location.href !== page || document.URL !== page || url.protocol !== "https:" || url.username || url.password || url.origin !== window.origin || !account || !secret || account === secret || account.type === "password" || secret.type !== "password" || !form || form !== target.passwordForm || !form.contains(account) || !form.contains(secret) || !(account.compareDocumentPosition(secret) & Node.DOCUMENT_POSITION_FOLLOWING) || account.value !== user || secret.value !== password || !exposed(account) || !exposed(secret) || document.querySelectorAll('input[type="password" i]').length !== 1)
      throw Error("Login form changed");
    const action = new URL(form.getAttribute("action") || page, document.baseURI);
    const destination = form.getAttribute("target");
    if (action.protocol !== "https:" || action.origin !== url.origin || action.username || action.password || form.getAttribute("method")?.toLowerCase() !== "post" || destination && destination !== "_self" || document.querySelector("base[target]") || destinations.has(target) && destinations.get(target) !== action.href) {
      throw Error("Submit destination changed");
    }
    checkSubmitters(form);
    for (const input of document.querySelectorAll("input[autocomplete]")) {
      if (input.form === form && /(?:^|\s)(?:new-password|one-time-code)(?:\s|$)/i.test(input.getAttribute("autocomplete"))) {
        throw Error("Not a login form");
      }
    }
    destinations.set(target, action.href);
  }
  function writeLogin(target, data, check) {
    const result = data;
    if (!result || typeof result.username !== "string" || typeof result.password !== "string" || result.username.length > 2048 || !result.password.length || result.password.length > 8192 || /[\r\n]/.test(result.username) || /[\r\n]/.test(result.password) || Object.keys(result).length !== 2)
      throw Error("Invalid login reply");
    let writes = 0;
    try {
      const user = result.username;
      fill(target, { user, password: result.password }, () => {
        check(writes === 0 ? "" : user);
        writes++;
      }, { includeEventData: false });
      check(user, result.password);
    } catch (error) {
      const { user, password } = target;
      if (writes === 2 && password?.value === result.password)
        password.value = "";
      if (writes && user?.value === result.username)
        user.value = "";
      throw error;
    }
  }

  // extensions/connect/client/userscript/mesh/site-contract.ts
  var host = "https://beta.keewebx.app";
  var popupUrl = host + "/connect/fill.html";
  var lifetime = 150000;
  var ready = "keewebx/site/1/ready";
  var attach = "keewebx/site/1/attach";
  var accepted = "keewebx/site/1/accepted";
  function validDeadline(until) {
    const now = Date.now();
    return typeof until === "number" && Number.isSafeInteger(until) && until > now && until <= now + lifetime;
  }

  // extensions/connect/client/userscript/mesh/sites.ts
  var key = (id) => "kwx-site-" + id;
  async function binding(id, proof, site, until) {
    const input = new TextEncoder().encode(JSON.stringify([id, proof, site, until]));
    const hash = await crypto.subtle.digest("SHA-256", input);
    return btoa(String.fromCharCode(...new Uint8Array(hash)));
  }
  var uuid = (id) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
  function receive(reminderPort) {
    const opener = window.opener;
    if (!opener || opener.closed)
      return;
    const stop = new AbortController;
    const { signal } = stop;
    const close = () => stop.abort();
    const timeout = setTimeout(close, 15000);
    signal.addEventListener("abort", () => clearTimeout(timeout));
    for (const name of ["pagehide", "popstate", "hashchange"])
      window.addEventListener(name, close, { signal });
    const current = () => !signal.aborted && location.href === popupUrl && opener === window.opener && !opener.closed;
    let used = false;
    async function accept(event) {
      if (used || !current() || !event.isTrusted || event.source !== opener || event.origin === host || event.data?.kind !== attach || event.ports.length !== 1)
        return;
      const { id, proof } = event.data;
      if (!uuid(id) || !uuid(proof))
        return;
      const ticket = await GM.getValue(key(id));
      if (!ticket || !validDeadline(ticket.until) || ticket.digest !== await binding(id, proof, event.origin, ticket.until) || used || !current())
        return;
      used = true;
      await GM.deleteValue(key(id));
      if (current() && validDeadline(ticket.until)) {
        const ports = [event.ports[0]];
        if (reminderPort && document.documentElement.dataset.kwxWake === "1")
          ports.push(reminderPort(ticket.until));
        window.postMessage({ kind: accepted, origin: event.origin, until: ticket.until }, host, ports);
      }
      close();
    }
    const announce = () => {
      window.addEventListener("message", (event) => {
        accept(event).catch(close);
      }, { signal });
      if (current())
        opener.postMessage(ready, "*");
    };
    if (document.readyState === "complete")
      announce();
    else
      window.addEventListener("load", announce, { once: true, signal });
  }
  var openHint = "kwx-picker-open";
  var hintMs = 8000;
  async function anotherPicker() {
    const until = await GM.getValue(openHint);
    const now = Date.now();
    return typeof until === "number" && until > now && until <= now + hintMs;
  }

  class Attempt {
    target;
    button;
    done;
    page = location.href;
    id = crypto.randomUUID();
    proof = crypto.randomUUID();
    deadline = Date.now() + lifetime;
    limit = performance.now() + lifetime;
    controller = new AbortController;
    channel = new MessageChannel;
    popup;
    sent = false;
    hint = 0;
    markOpen() {
      if (this.hint > Date.now() + hintMs / 2)
        return;
      this.hint = Date.now() + hintMs;
      GM.setValue(openHint, this.hint).catch(() => {});
    }
    constructor(target, button, done) {
      this.target = target;
      this.button = button;
      this.done = done;
    }
    check = (user = "", password = "") => {
      if (!this.button.isConnected || this.controller.signal.aborted || !validDeadline(this.deadline) || performance.now() >= this.limit || !this.popup || this.popup.closed)
        throw Error("Request ended");
      if (location.href !== this.page)
        throw Error("Page changed");
      if (this.target)
        siteForm(this.target, this.page, user, password);
    };
    cancel = () => this.finish("Fill with KeeWebX");
    dismiss() {
      this.cancel();
      this.popup?.close();
    }
    finish(text, filled = false) {
      if (this.controller.signal.aborted)
        return;
      this.controller.abort();
      this.channel.port1.postMessage(filled ? "filled" : "cancel");
      this.channel.port1.close();
      this.channel.port2.close();
      Promise.resolve().then(() => GM.deleteValue(key(this.id))).catch(() => {});
      if (this.hint)
        GM.getValue(openHint).then((until) => {
          if (until === this.hint)
            return GM.deleteValue(openHint);
        }).catch(() => {});
      this.done(text);
    }
    async start() {
      const { signal } = this.controller;
      try {
        if (await anotherPicker())
          return this.finish("Finish the other KeeWebX request first");
        if (signal.aborted || location.href !== this.page || document.hidden || !this.button.isConnected)
          return this.cancel();
        if (this.target)
          siteForm(this.target, this.page);
        const timer = setInterval(() => {
          try {
            this.check();
            this.markOpen();
          } catch {
            this.cancel();
          }
        }, 500);
        signal.addEventListener("abort", () => clearInterval(timer));
        for (const name of ["pagehide", "hashchange", "popstate"])
          window.addEventListener(name, this.cancel, { signal });
        window.addEventListener("input", (event) => {
          if (event.isTrusted && this.target && (event.target === this.target.user || event.target === this.target.password))
            this.cancel();
        }, { signal, capture: true });
        window.addEventListener("message", (event) => {
          if (this.sent || !event.isTrusted || event.source !== this.popup || event.origin !== host || event.data !== ready || event.ports.length)
            return;
          this.sent = true;
          try {
            this.check();
            this.popup.postMessage({ kind: attach, id: this.id, proof: this.proof }, host, [this.channel.port2]);
          } catch {
            this.cancel();
          }
        }, { signal });
        this.channel.port1.onmessage = (event) => {
          try {
            this.check();
            if (!this.sent || event.data === "cancel")
              return this.cancel();
            if (event.data === "busy")
              return this.finish("Finish the other KeeWebX request first");
            if (!this.target)
              return this.channel.port1.postMessage("no-form");
            if (event.data === "check")
              return this.channel.port1.postMessage("ready");
            writeLogin(this.target, event.data, this.check);
            this.finish("Filled · Review before signing in", true);
          } catch {
            this.cancel();
          }
        };
        this.channel.port1.onmessageerror = this.cancel;
        this.popup = window.open("about:blank", "_blank", "popup,width=420,height=640");
        if (!this.popup)
          return this.finish("Allow the KeeWebX popup and try again");
        this.check();
        const digest = await binding(this.id, this.proof, location.origin, this.deadline);
        this.check();
        await GM.setValue(key(this.id), { digest, until: this.deadline });
        if (signal.aborted)
          return void await GM.deleteValue(key(this.id));
        this.check();
        this.markOpen();
        this.popup.location.replace(popupUrl);
      } catch {
        this.cancel();
      }
    }
  }
  function icon() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 32 32");
    svg.setAttribute("width", "32");
    svg.setAttribute("height", "32");
    svg.style.pointerEvents = "none";
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M24.5 10a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0M18.5 12.5 8 23m3-3 3 3M8 8l5 5m5 5 6 6");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "white");
    path.setAttribute("stroke-width", "2.8");
    path.setAttribute("stroke-linecap", "round");
    svg.append(path);
    return svg;
  }
  function install(reminderPort) {
    if (window !== top || !isSecureContext || location.protocol !== "https:" || new URL(location.href).username || new URL(location.href).password || typeof GM_info === "undefined" || GM_info.injectInto !== "content" || typeof GM === "undefined" || typeof GM.getValue !== "function" || typeof GM.setValue !== "function" || typeof GM.deleteValue !== "function")
      return;
    if (location.href === popupUrl)
      return receive(reminderPort);
    if ([].length && ![].includes(location.origin))
      return;
    const labels = location.hostname.split(".");
    if (location.origin !== window.origin || location.origin.length > 160 || labels.length < 2 || !/^[a-z]/.test(labels[labels.length - 1]) || !labels.every((label2) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label2)) || location.hostname === new URL(host).hostname || /(^|\.)keewebx\.app$/.test(location.hostname) || !document.body || !(document instanceof HTMLDocument))
      return;
    const button = document.createElement("button");
    button.id = "kwx-connect";
    button.type = "button";
    const css = "all:initial;position:fixed;touch-action:none;user-select:none;z-index:2147483646;display:grid;place-items:center;" + "color:white;background:#1453cf;border-radius:50%;cursor:pointer;" + "box-shadow:0 3px 12px #14264240;font:700 19px system-ui;outline-offset:3px;";
    button.style.cssText = css;
    const position = new LauncherPosition(button, GM);
    const label = (text) => {
      button.setAttribute("aria-label", text);
      button.title = text + " · Drag to move · Home to reset position";
    };
    button.append(icon());
    label("KeeWebX · Pair or fill");
    button.addEventListener("focus", () => {
      button.style.outline = "3px solid #5495ff";
    });
    button.addEventListener("blur", () => {
      button.style.outline = "";
    });
    let pending;
    button.addEventListener("click", (event) => {
      if (!event.isTrusted || event.target !== button || !button.isConnected || document.hidden)
        return;
      event.preventDefault();
      if (position.suppressClick(event))
        return;
      if (pending)
        return pending.dismiss();
      let target;
      try {
        target = targets();
        siteForm(target, location.href);
      } catch {
        target = undefined;
      }
      label("Cancel KeeWebX request");
      button.textContent = "×";
      pending = new Attempt(target, button, (text) => {
        pending = undefined;
        label(text);
        button.replaceChildren(icon());
      });
      pending.start();
    });
    document.body.append(button);
  }

  // shared/mesh/src/push-endpoint.ts
  function webPushAudience(endpoint) {
    if (typeof endpoint !== "string" || endpoint.length > 2048)
      throw Error("unsupported push endpoint");
    if (/^https:\/\/web\.push\.apple\.com\/[a-zA-Z0-9_-]{16,1024}$/.test(endpoint))
      return "https://web.push.apple.com";
    if (/^https:\/\/updates\.push\.services\.mozilla\.com\/wpush\/v2\/[a-zA-Z0-9_-]{16,1024}$/.test(endpoint)) {
      return "https://updates.push.services.mozilla.com";
    }
    if (/^https:\/\/fcm\.googleapis\.com\/fcm\/send\/[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?$/.test(endpoint) && endpoint.length >= "https://fcm.googleapis.com/fcm/send/".length + 16)
      return "https://fcm.googleapis.com";
    throw Error("unsupported push endpoint");
  }

  // scripts/connect-sites/adapter.ts
  function reminderPort(until) {
    const { port1, port2 } = new MessageChannel;
    const stop = new AbortController;
    const close = () => {
      stop.abort();
      port1.close();
    };
    const timer = setTimeout(close, until - Date.now());
    const { signal } = stop;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    window.addEventListener("pagehide", close, { signal });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden)
        close();
    }, { signal });
    let used = false;
    port1.onmessage = async (event) => {
      if (!event.data || used || !validDeadline(until) || document.hidden || location.href !== popupUrl)
        return close();
      used = true;
      let status = 0;
      try {
        const { url, authorization } = event.data;
        if ([].length)
          throw Error("Local fixture");
        webPushAudience(url);
        if (typeof authorization !== "string" || authorization.length > 1024 || !/^vapid t=[\w-]+\.[\w-]+\.[\w-]{86}, k=[\w-]{87}$/.test(authorization))
          throw Error("Invalid authorization");
        const response = await fetch(url, {
          method: "POST",
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers: { Authorization: authorization, TTL: "30" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
        });
        response.body?.cancel().catch(() => {});
        if (!response.redirected && response.url === url)
          status = response.status;
      } catch {}
      port1.postMessage(status);
      close();
    };
    return port2;
  }
  install(reminderPort);
})();
