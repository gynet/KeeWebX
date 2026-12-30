// ==UserScript==
// @name         KeeWebX Connect Mesh Beta
// @namespace    https://connect-beta.keewebx.app/
// @version      0.1.0-beta.1
// @description  Request a single approved demo login. Firefox and Violentmonkey only. Never use a real password.
// @match        https://login-beta.keewebx.app/
// @match        https://connect-beta.keewebx.app/
// @noframes
// @run-at       document-idle
// @inject-into  content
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
  function setInputText(input, text) {
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (nativeValueSetter) {
      nativeValueSetter.call(input, text);
    } else {
      input.value = text;
    }
    input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: text, bubbles: true }));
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
  function fill(target, values, assertLive = () => {}) {
    if (target.user && typeof values.user !== "string")
      throw new Error("KeeWebX did not return a username.");
    if (target.password && typeof values.password !== "string")
      throw new Error("KeeWebX did not return a password.");
    assertLive();
    assertTargets(target);
    if (target.user && typeof values.user === "string")
      setInputText(target.user, values.user);
    assertLive();
    assertTargets(target);
    if (target.password) {
      setInputText(target.password, values.password);
    }
  }
  // extensions/connect/client/mesh/handoff.ts
  var login = "https://login-beta.keewebx.app";
  var companion = "https://connect-beta.keewebx.app";
  function pinnedHost(value) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && url.origin === value && !url.hostname.endsWith(".") && !url.hostname.includes("*"))
        return url.hostname;
    } catch {}
  }
  var site = pinnedHost(login);
  var client = pinnedHost(companion);
  var pinned = !!site && !!client && site !== client;
  var timeoutMs = 45000;
  var ready = "kwx-lab/2/ready";
  var attach = "kwx-lab/2/attach";
  var accepted = "kwx-lab/2/accepted";
  var cancel = "kwx-lab/2/cancel";
  var filled = "kwx-lab/2/filled";
  function liveTicket(until) {
    const now = Date.now();
    return typeof until === "number" && Number.isSafeInteger(until) && now < until && until <= now + timeoutMs;
  }

  // extensions/connect/client/userscript/mesh/index.ts
  var ticketKey = (id) => "connect-lab-" + id;
  var idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  function receiveTicket() {
    const opener = window.opener;
    if (!opener || opener.closed)
      return;
    const lifetime = new AbortController;
    const { signal } = lifetime;
    const stop = () => lifetime.abort();
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    window.addEventListener("pagehide", stop, { signal });
    window.addEventListener("popstate", stop, { signal });
    window.addEventListener("hashchange", stop, { signal });
    const current = () => !signal.aborted && location.href === companion + "/" && window.opener === opener && !opener.closed;
    let used = false;
    async function receive(event) {
      if (used || !event.isTrusted || !current() || event.origin !== login || event.source !== opener || event.data?.kind !== attach || Object.keys(event.data).length !== 3 || event.ports.length !== 1)
        return;
      const { id, proof } = event.data;
      if (typeof id !== "string" || !idPattern.test(id) || typeof proof !== "string" || !idPattern.test(proof))
        return;
      const ticket = await GM.getValue(ticketKey(id));
      if (used || !current() || !ticket || ticket.proof !== proof || !liveTicket(ticket.until))
        return;
      used = true;
      await GM.deleteValue(ticketKey(id));
      if (current() && liveTicket(ticket.until)) {
        window.postMessage({ kind: accepted, origin: event.origin, until: ticket.until }, companion, [event.ports[0]]);
      }
      stop();
    }
    const announce = () => {
      if (!current())
        return stop();
      window.addEventListener("message", (event) => {
        receive(event).catch(stop);
      }, { signal });
      opener.postMessage(ready, login);
    };
    if (document.readyState === "complete")
      announce();
    else
      window.addEventListener("load", announce, { once: true, signal });
  }
  function safeForm(target, user = "", password = "") {
    assertTargets(target);
    const form = target.userForm;
    if (window !== window.top || location.href !== login + "/" || !target.user || !target.password || target.user.value !== user || target.password.value !== password || !form || form !== target.passwordForm || form.action !== login + "/" || form.method !== "post" || form.target !== "" && form.target !== "_self" || document.querySelector("base[target]"))
      throw Error("Login form changed");
    for (const control of document.querySelectorAll("[formaction],[formmethod],[formtarget],[formenctype]")) {
      if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && control.form === form) {
        throw Error("Submit destination changed");
      }
    }
  }
  var changed = "Check the login form. Use an empty username and password and stay on this page.";
  var ended = "Request ended. Check pairing and approval, then try again.";

  class FillAttempt {
    target;
    controls;
    complete;
    started = Date.now();
    deadline = this.started + timeoutMs;
    maxTime = performance.now() + timeoutMs;
    channel = new MessageChannel;
    id = crypto.randomUUID();
    proof = crypto.randomUUID();
    lifetime = new AbortController;
    timer = setTimeout(() => this.finish("Request expired. Try again."), timeoutMs);
    monitor = setInterval(() => {
      if (!this.popup || this.popup.closed)
        this.finish("The approval window closed.");
    }, 500);
    observer = new MutationObserver(() => {
      try {
        this.check();
      } catch {
        this.finish(changed);
      }
    });
    popup = null;
    sent = false;
    constructor(target, controls, complete) {
      this.target = target;
      this.controls = controls;
      this.complete = complete;
    }
    async start() {
      const { signal } = this.lifetime;
      try {
        safeForm(this.target);
        this.controls.button.textContent = "Cancel request";
        this.controls.status.textContent = "Waiting for approval. Keep the login form empty.";
        window.addEventListener("pagehide", this.cancel, { signal });
        window.addEventListener("popstate", this.cancel, { signal });
        window.addEventListener("hashchange", this.cancel, { signal });
        window.addEventListener("input", (event) => {
          if (event.isTrusted && (event.target === this.target.user || event.target === this.target.password)) {
            this.finish(changed);
          }
        }, { capture: true, signal });
        window.addEventListener("message", (event) => {
          if (event.isTrusted && !this.sent && event.origin === companion && event.source === this.popup && event.data === ready && !event.ports.length) {
            this.sent = true;
            try {
              this.check();
              this.popup.postMessage({ kind: attach, id: this.id, proof: this.proof }, companion, [this.channel.port2]);
            } catch {
              this.finish(ended);
            }
          }
        }, { signal });
        this.observer.observe(document, { subtree: true, childList: true, attributes: true });
        this.channel.port1.onmessage = (event) => this.apply(event.data);
        this.channel.port1.onmessageerror = () => this.finish(ended);
        this.popup = window.open("about:blank", "_blank");
        if (!this.popup)
          return this.finish("Allow the KeeWebX popup, then try again.");
        this.check();
        await GM.setValue(ticketKey(this.id), { proof: this.proof, until: this.deadline });
        if (signal.aborted) {
          await GM.deleteValue(ticketKey(this.id));
          return;
        }
        this.check();
        this.popup.location.replace(companion + "/");
      } catch {
        this.finish(ended);
      }
    }
    cancel = () => this.finish("Request cancelled.", "cancelled");
    check(user = "", password = "") {
      if (this.lifetime.signal.aborted || Date.now() < this.started || Date.now() >= this.deadline || performance.now() >= this.maxTime || !this.popup || this.popup.closed || !this.controls.button.isConnected) {
        throw Error("Expired request");
      }
      safeForm(this.target, user, password);
    }
    apply(data) {
      const result = data;
      if (!this.sent || !result || typeof result.username !== "string" || typeof result.password !== "string" || result.username.length > 2048 || !result.password.length || result.password.length > 8192 || /[\r\n]/.test(result.username) || /[\r\n]/.test(result.password) || Object.keys(result).length !== 2)
        return this.finish(ended);
      let writes = 0;
      try {
        const user = result.username;
        fill(this.target, { user, password: result.password }, () => {
          this.check(writes === 0 ? "" : user);
          writes++;
        });
        this.check(user, result.password);
        this.finish("Check the login details. KeeWebX has not submitted the form.", "filled");
      } catch {
        const { user, password } = this.target;
        if (writes === 2 && password?.value === result.password)
          password.value = "";
        if (writes && user?.value === result.username)
          user.value = "";
        this.finish(changed);
      }
    }
    finish(message, outcome = "failed") {
      if (this.lifetime.signal.aborted)
        return;
      this.lifetime.abort();
      clearTimeout(this.timer);
      clearInterval(this.monitor);
      this.observer.disconnect();
      this.channel.port1.postMessage(outcome === "filled" ? filled : cancel);
      this.channel.port1.close();
      this.channel.port2.close();
      Promise.resolve().then(() => GM.deleteValue(ticketKey(this.id))).catch(() => {});
      this.controls.button.textContent = outcome === "filled" ? "Filled · Review before signing in" : outcome === "cancelled" ? "Cancelled · Try again" : "Not filled · Try again";
      this.controls.button.disabled = outcome === "filled";
      this.controls.status.textContent = message;
      this.complete();
    }
  }
  function install() {
    if (!pinned || window !== window.top || !window.isSecureContext || typeof GM_info === "undefined" || GM_info.injectInto !== "content" || typeof GM === "undefined" || typeof GM.getValue !== "function" || typeof GM.setValue !== "function" || typeof GM.deleteValue !== "function")
      return;
    if (location.href === companion + "/")
      return receiveTicket();
    if (location.href !== login + "/")
      return;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Fill with KeeWebX (Beta)";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    let pending;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      if (!event.isTrusted || event.target !== button || !button.isConnected || button.disabled)
        return;
      if (pending)
        return pending.cancel();
      if (location.href !== login + "/")
        return;
      try {
        const target = targets();
        safeForm(target);
        pending = new FillAttempt(target, { button, status }, () => {
          pending = undefined;
        });
        pending.start();
      } catch {
        button.textContent = "Not filled · Try again";
        status.textContent = changed;
      }
    });
    document.body.append(button, status);
  }
  install();
})();
