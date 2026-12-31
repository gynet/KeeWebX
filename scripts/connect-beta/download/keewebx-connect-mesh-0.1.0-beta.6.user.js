// ==UserScript==
// @name         KeeWebX Connect Mesh Beta
// @namespace    https://beta.keewebx.app/connect/
// @version      0.1.0-beta.6
// @description  Request a single approved demo login. Firefox and Violentmonkey only. Never use a real password.
// @match        https://beta.keewebx.app/connect/demo.html
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM_info
// @downloadURL  none
// @updateURL    none
// ==/UserScript==
(() => {
  // extensions/connect/client/userscript/mesh/demo-contract.ts
  var betaOrigin = "https://beta.keewebx.app";
  var betaDemo = betaOrigin + "/connect/demo.html";
  var requestDemo = "keewebx/connect/demo/request/1";
  var fillDeadline = 45000;
  function onDemoPage() {
    return window.top === window && !window.opener && window.isSecureContext && location.href === betaDemo;
  }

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
  // extensions/connect/client/userscript/mesh/safe-form.ts
  function safeForm(target, page, user = "", password = "") {
    assertTargets(target);
    const form = target.userForm;
    if (window !== window.top || location.href !== page || !target.user || !target.password || target.user.value !== user || target.password.value !== password || !form || form !== target.passwordForm || form.action !== page || form.method !== "post" || form.target !== "" && form.target !== "_self" || document.querySelector("base[target]"))
      throw Error("Login form changed");
    for (const control of document.querySelectorAll("[formaction],[formmethod],[formtarget],[formenctype]")) {
      if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && control.form === form) {
        throw Error("Submit destination changed");
      }
    }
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

  // extensions/connect/client/userscript/mesh/demo-target.ts
  class DemoTarget {
    button;
    fields;
    page = document;
    started = Date.now();
    tick = performance.now();
    constructor(button) {
      this.button = button;
      const user = document.querySelector("#username");
      if (!user)
        throw Error("Missing form");
      this.fields = targets(user);
      this.check();
    }
    remaining() {
      const wall = Date.now() - this.started;
      const elapsed = performance.now() - this.tick;
      if (wall < 0 || elapsed < 0)
        return 0;
      return Math.max(0, Math.ceil(fillDeadline - Math.max(wall, elapsed)));
    }
    check(account = "", secret = "") {
      const { user, password } = this.fields;
      if (!this.remaining() || !onDemoPage() || this.page !== document || !this.button.isConnected || this.button !== document.getElementById("fill") || !user || user.type !== "text" || user !== document.getElementById("username") || !password || password.type !== "password" || password !== document.getElementById("password") || document.querySelectorAll("#fill, #username, #password").length !== 3) {
        throw Error("Stale form");
      }
      safeForm(this.fields, betaDemo, account, secret);
    }
  }

  // extensions/connect/client/userscript/mesh/demo.ts
  function install() {
    if (!onDemoPage())
      return;
    const notice = document.getElementById("missing");
    if (!notice)
      return;
    if (typeof GM_info === "undefined" || GM_info?.injectInto !== "content") {
      notice.setAttribute("data-connect-blocked", "");
      return;
    }
    const button = document.querySelector("#fill");
    if (!button)
      return;
    button.addEventListener("click", (event) => {
      if (!event.isTrusted || event.target !== button || !onDemoPage() || button.disabled || !document.hasFocus() || document.hidden)
        return;
      try {
        let check = function(account = "", secret = "") {
          stop.signal.throwIfAborted();
          target.check(account, secret);
        };
        const target = new DemoTarget(button);
        const { port1, port2 } = new MessageChannel;
        const stop = new AbortController;
        const finish = (ok = false) => {
          if (stop.signal.aborted)
            return;
          stop.abort();
          clearTimeout(timeout);
          observer.disconnect();
          port1.postMessage(ok);
          port1.close();
        };
        const timeout = setTimeout(finish, target.remaining());
        const observer = new MutationObserver(() => {
          try {
            check();
          } catch {
            finish();
          }
        });
        observer.observe(document, { attributes: true, childList: true, subtree: true });
        for (const name of ["pagehide", "hashchange", "popstate"]) {
          window.addEventListener(name, () => finish(), { signal: stop.signal });
        }
        for (const input of [target.fields.user, target.fields.password]) {
          input.addEventListener("input", (e) => {
            if (e.isTrusted)
              finish();
          }, { signal: stop.signal });
        }
        port1.onmessageerror = () => finish();
        port1.onmessage = ({ data, ports, isTrusted }) => {
          try {
            if (!isTrusted || ports.length)
              return finish();
            writeLogin(target.fields, data, check);
            finish(true);
          } catch {
            finish();
          }
        };
        button.disabled = true;
        window.postMessage(requestDemo, betaOrigin, [port2]);
      } catch {
        notice.textContent = "Leave both original fields empty and try again.";
        notice.hidden = false;
      }
    });
    notice.hidden = true;
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", install, { once: true });
  } else {
    install();
  }
})();
