const NATIVE_HOST_NAME = "com.antigravity.browser_bridge";
const NATIVE_RECONNECT_ALARM = "antigravity-native-reconnect";
const panelPorts = new Set();
const attachedTabs = new Set();
const detachTimers = new Map();
const tabLocks = new Map();
const autoMutedTabs = new Set();
const axCache = new Map();
let nativePort = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
const pendingNativeRequests = new Map();

const HIGH_RISK_METHODS = new Set([
  "page.evaluate",
  "cdp.command",
  "native.hostCommand"
]);

const KEY_CODES = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 }
};

function rpcError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function broadcast(message) {
  for (const port of panelPorts) {
    try {
      port.postMessage(message);
    } catch (_) {
      panelPorts.delete(port);
    }
  }
}

async function audit(action, status, details) {
  try {
    const stored = await chrome.storage.session.get("antigravityAuditLog");
    const logs = stored.antigravityAuditLog || [];
    logs.push({
      time: new Date().toISOString(),
      action,
      status,
      details: details || {}
    });
    await chrome.storage.session.set({
      antigravityAuditLog: logs.slice(-300)
    });
  } catch (_) {
    chrome.runtime.lastError;
  }
}

function fingerprint(value) {
  let hash = 2166136261;
  const text = String(value || "");
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function checkConfirmation(method, params) {
  const sensitiveSelector = /password|token|secret|otp|captcha|card|cvv|api[-_]?key/i.test(
    String(params.selector || "")
  );
  let agentOwned = Boolean(params.agentOwned);
  if (method === "tabs.close" && !agentOwned && typeof params.tabId === "number") {
    const stored = await chrome.storage.session.get(`tab:${params.tabId}`);
    agentOwned = Boolean(stored?.[`tab:${params.tabId}`]?.agentOwned);
  }
  const risky =
    HIGH_RISK_METHODS.has(method) ||
    (method === "page.fill" && (params.sensitive || sensitiveSelector)) ||
    (method === "tabs.close" && !agentOwned);

  if (!risky || params.confirmed === true) {
    return;
  }

  const summary = {
    method,
    tabId: params.tabId ?? null,
    selector: params.selector ?? null,
    elementIndex: params.elementIndex ?? null
  };

  throw rpcError("CONFIRMATION_REQUIRED", "此操作需要用户确认后再执行。", {
    fingerprint: fingerprint(JSON.stringify(summary)),
    summary
  });
}

function ensureNativePort() {
  if (nativePort) {
    return nativePort;
  }

  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort.onDisconnect.addListener(() => {
      nativePort = null;
      for (const pending of pendingNativeRequests.values()) {
        pending.reject(rpcError("NATIVE_HOST_DISCONNECTED", "Native host disconnected."));
      }
      pendingNativeRequests.clear();
      broadcast({
        jsonrpc: "2.0",
        method: "native.status",
        params: {
          connected: false,
          error: chrome.runtime.lastError?.message || "Native host disconnected."
        }
      });
      scheduleNativeReconnect();
    });
    nativePort.onMessage.addListener(async (message) => {
      reconnectAttempts = 0;
      if (!message) {
        return;
      }

      if (message.id !== undefined && pendingNativeRequests.has(message.id)) {
        const pending = pendingNativeRequests.get(message.id);
        pendingNativeRequests.delete(message.id);
        if (message.error) {
          pending.reject(
            rpcError(
              message.error.code || "NATIVE_ERROR",
              message.error.message || "Native host returned an error.",
              message.error.details
            )
          );
        } else {
          pending.resolve(message.result);
        }
        return;
      }

      if (typeof message.method === "string") {
        const response = await dispatch(message, { source: "native" });
        try {
          nativePort.postMessage(response);
        } catch (error) {
          await audit("native.response", "error", { message: error.message });
        }
      }
    });
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempts = 0;
    broadcast({
      jsonrpc: "2.0",
      method: "native.status",
      params: { connected: true }
    });
    return nativePort;
  } catch (error) {
    broadcast({
      jsonrpc: "2.0",
      method: "native.status",
      params: { connected: false, error: error.message }
    });
    throw rpcError("NATIVE_HOST_UNAVAILABLE", error.message);
  }
}

function nativeRequest(method, params = {}, timeoutMs = 15000) {
  const port = ensureNativePort();
  const id = `native-${Date.now()}-${Math.floor(Math.random() * 100000)}`;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingNativeRequests.delete(id);
      reject(rpcError("NATIVE_REQUEST_TIMEOUT", `Native request timed out: ${method}`));
    }, timeoutMs);

    pendingNativeRequests.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      }
    });

    try {
      port.postMessage({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      clearTimeout(timer);
      pendingNativeRequests.delete(id);
      reject(rpcError("NATIVE_SEND_FAILED", error.message));
    }
  });
}

async function getTab(tabId) {
  if (typeof tabId !== "number") {
    throw rpcError("INVALID_TAB_ID", "tabId 必须是数字。");
  }
  const tab = await waitForTabReady(tabId);
  if (!tab.url || !/^https?:\/\//i.test(tab.url)) {
    throw rpcError("UNSUPPORTED_TAB", "只能操作 http/https 页面。");
  }
  if (tab.incognito) {
    throw rpcError("INCOGNITO_BLOCKED", "出于安全原因，不操作无痕窗口。");
  }
  return tab;
}

async function waitForTabReady(tabId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let tab = await chrome.tabs.get(tabId);
  while (Date.now() < deadline) {
    if (tab.status === "complete" && tab.url) {
      return tab;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    tab = await chrome.tabs.get(tabId);
  }
  return tab;
}

function runWithTabLock(tabId, fn) {
  const prev = tabLocks.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (tabLocks.get(tabId) === next) {
      tabLocks.delete(tabId);
    }
  });
  tabLocks.set(tabId, next);
  return next;
}

async function muteTabIfBackground(tab) {
  if (!tab || typeof tab.id !== "number" || tab.active || tab.mutedInfo?.muted) {
    return;
  }
  try {
    await chrome.tabs.update(tab.id, { muted: true });
    autoMutedTabs.add(tab.id);
  } catch (_) {
    // 忽略标签页已关闭等情况
  }
}

async function unmuteTabIfAutoMuted(tabId) {
  if (!autoMutedTabs.has(tabId)) {
    return;
  }
  autoMutedTabs.delete(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (
      tab.mutedInfo?.muted &&
      tab.mutedInfo?.reason === "extension" &&
      tab.mutedInfo?.extensionId === chrome.runtime.id
    ) {
      await chrome.tabs.update(tabId, { muted: false });
    }
  } catch (_) {
    // 忽略标签页已关闭
  }
}

function scheduleAutoDetach(tabId, delayMs = 30000) {
  const existing = detachTimers.get(tabId);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    detachTimers.delete(tabId);
    detach(tabId).catch(() => {});
  }, delayMs);
  detachTimers.set(tabId, timer);
}

async function cdp(tabId, method, params = {}) {
  return runWithTabLock(tabId, async () => {
    if (!attachedTabs.has(tabId)) {
      await chrome.debugger.attach({ tabId }, "1.3");
      attachedTabs.add(tabId);
    }
    return chrome.debugger.sendCommand({ tabId }, method, params);
  });
}

async function detach(tabId) {
  return runWithTabLock(tabId, async () => {
    const existing = detachTimers.get(tabId);
    if (existing) {
      clearTimeout(existing);
      detachTimers.delete(tabId);
    }
    try {
      await chrome.tabs.sendMessage(tabId, { type: "AGENT_OVERLAY_HIDE" });
    } catch (_) {
      // 忽略标签页已关闭或未注入脚本的情况
    }
    if (!attachedTabs.has(tabId)) {
      return { detached: false };
    }
    try {
      await chrome.debugger.detach({ tabId });
    } finally {
      attachedTabs.delete(tabId);
    }
    return { detached: true };
  });
}

function centerOfQuad(quad) {
  if (!Array.isArray(quad) || quad.length < 4) {
    throw rpcError("NO_BOX_MODEL", "无法获取元素坐标。");
  }
  const x = quad.reduce((sum, point) => sum + point.x, 0) / quad.length;
  const y = quad.reduce((sum, point) => sum + point.y, 0) / quad.length;
  return { x, y };
}

async function resolvePoint(tabId, params) {
  if (typeof params.x === "number" && typeof params.y === "number") {
    return { x: params.x, y: params.y };
  }

  if (params.elementIndex !== undefined) {
    const nodes = axCache.get(tabId);
    const entry = nodes?.get(Number(params.elementIndex));
    if (!entry) {
      throw rpcError("AX_INDEX_MISSING", "请先调用 page.axState，或使用 selector/x/y。");
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      args: [Number(params.elementIndex)],
      func: (idx) => {
        const el = document.querySelector(`[data-ag-idx="${idx}"]`);
        if (!el) return null;
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
    });
    if (res?.result) {
      return res.result;
    }
    if (entry.point) {
      return entry.point;
    }
    throw rpcError("ELEMENT_NOT_FOUND", `元素 ${params.elementIndex} 已失效，请重新调用 page.axState。`);
  }

  if (params.selector) {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      args: [params.selector],
      func: (sel) => {
        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const s = getComputedStyle(el);
          return s.visibility !== "hidden" && s.display !== "none";
        };
        const dialogs = Array.from(document.querySelectorAll('.el-dialog, .el-select-dropdown, .el-picker-panel, [role="dialog"], [role="listbox"]'))
          .filter(isVisible);
        let target = null;
        for (let i = dialogs.length - 1; i >= 0; i--) {
          const found = Array.from(dialogs[i].querySelectorAll(sel)).find(isVisible);
          if (found) {
            target = found;
            break;
          }
        }
        if (!target) {
          target = Array.from(document.querySelectorAll(sel)).find(isVisible) || document.querySelector(sel);
        }
        if (!target) return null;
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
    });
    const point = res?.result;
    if (!point) {
      throw rpcError("ELEMENT_NOT_FOUND", `未找到 selector: ${params.selector}`);
    }
    return point;
  }

  throw rpcError("MISSING_TARGET", "必须提供 selector、elementIndex 或 x/y。");
}

async function dispatchMouse(tabId, point, clickCount = 1) {
  await cdp(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none"
  });
  await cdp(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount
  });
  await cdp(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount
  });
}

async function setValueBySelector(tabId, selector, value) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    args: [selector, value],
    func: (sel, val) => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = getComputedStyle(el);
        return s.visibility !== "hidden" && s.display !== "none";
      };
      const dialogs = Array.from(document.querySelectorAll('.el-dialog, [role="dialog"]')).filter(isVisible);
      let element = null;
      for (let i = dialogs.length - 1; i >= 0; i--) {
        const found = Array.from(dialogs[i].querySelectorAll(sel)).find(isVisible);
        if (found) {
          element = found;
          break;
        }
      }
      if (!element) {
        element = Array.from(document.querySelectorAll(sel)).find(isVisible) || document.querySelector(sel);
      }
      if (!element) return false;
      const prototype = element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) {
        setter.call(element, val);
      } else {
        element.value = val;
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      if (element.closest(".el-date-editor")) {
        element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        element.blur();
      }
      return true;
    }
  });
  if (res?.result !== true) {
    throw rpcError("ELEMENT_NOT_FOUND", `未找到输入框: ${selector}`);
  }
}

async function setValueByAxIndex(tabId, elementIndex, value) {
  const entry = axCache.get(tabId)?.get(Number(elementIndex));
  if (!entry) {
    throw rpcError("AX_INDEX_MISSING", "请先调用 page.axState，或使用 selector。");
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    args: [Number(elementIndex), value],
    func: (idx, val) => {
      const element = document.querySelector(`[data-ag-idx="${idx}"]`);
      if (!element) return false;
      const prototype = element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) setter.call(element, val);
      else element.value = val;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      if (element.closest(".el-date-editor")) {
        element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        element.blur();
      }
      return true;
    }
  });
  if (res?.result !== true) {
    throw rpcError("NODE_RESOLVE_FAILED", `无法定位元素 ${elementIndex}，请重新调用 page.axState。`);
  }
}

async function handleAxState(tabId) {
  await getTab(tabId);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: () => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const s = getComputedStyle(el);
        return s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0";
      };

      document.querySelectorAll("[data-ag-idx]").forEach((el) => el.removeAttribute("data-ag-idx"));

      const selector = [
        "button",
        "a[href]",
        "input:not([type=hidden])",
        "textarea",
        "select",
        "[role=button]",
        "[role=combobox]",
        "[role=option]",
        ".el-select",
        ".el-select-dropdown__item",
        ".el-upload"
      ].join(",");

      const activeContainers = Array.from(
        document.querySelectorAll('.el-select-dropdown, .el-picker-panel, .el-dialog, [role="dialog"], [role="listbox"]')
      ).filter(isVisible);

      const seen = new Set();
      const ordered = [];
      for (let i = activeContainers.length - 1; i >= 0; i--) {
        for (const el of activeContainers[i].querySelectorAll(selector)) {
          if (!seen.has(el) && isVisible(el)) {
            seen.add(el);
            ordered.push({ el, inPopup: true });
          }
        }
      }
      for (const el of document.querySelectorAll(selector)) {
        if (!seen.has(el) && isVisible(el)) {
          seen.add(el);
          ordered.push({ el, inPopup: false });
        }
      }

      const items = [];
      let idx = 0;
      for (const { el, inPopup } of ordered) {
        if (idx >= 120) break;
        const rect = el.getBoundingClientRect();
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") || (el.classList.contains("el-select") ? "select" : tag);
        const placeholder = el.getAttribute("placeholder") || el.querySelector("[placeholder]")?.getAttribute("placeholder") || "";
        const label = (
          el.closest(".el-form-item")?.querySelector(".el-form-item__label")?.innerText ||
          el.getAttribute("aria-label") ||
          el.innerText ||
          ""
        ).replace(/\s+/g, " ").trim().slice(0, 40);
        const val = "value" in el && el.value ? String(el.value).slice(0, 40) : "";
        el.setAttribute("data-ag-idx", String(idx));
        items.push({
          idx,
          role,
          inPopup,
          label,
          placeholder,
          value: val,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2)
        });
        idx += 1;
      }
      return items;
    }
  });

  const items = res?.result || [];
  const indexMap = new Map();
  const lines = [];
  for (const item of items) {
    indexMap.set(item.idx, { point: { x: item.x, y: item.y }, role: item.role, label: item.label });
    const parts = [`${item.idx} ${item.role}`];
    if (item.inPopup) parts.push("[弹窗]");
    if (item.label) parts.push(JSON.stringify(item.label));
    if (item.placeholder) parts.push(`placeholder=${JSON.stringify(item.placeholder)}`);
    if (item.value) parts.push(`value=${JSON.stringify(item.value)}`);
    parts.push(`@(${item.x},${item.y})`);
    lines.push(parts.join(" "));
  }

  axCache.set(tabId, indexMap);
  return {
    text: lines.join("\n"),
    count: lines.length,
    hint: "使用 elementIndex 调用 page.click 或 page.fill，或直接使用 @(x,y) 坐标。"
  };
}

const AGENT_TAB_GROUP_TITLE = "Antigravity";
const AGENT_TAB_GROUP_COLOR = "blue";

async function ensureTabInAgentGroup(tab) {
  try {
    if (!tab || typeof tab.id !== "number" || !chrome.tabs?.group || !chrome.tabGroups) {
      return tab?.groupId ?? -1;
    }
    if (typeof tab.groupId === "number" && tab.groupId !== -1) {
      return tab.groupId;
    }
    const existingGroups = await chrome.tabGroups.query({
      windowId: tab.windowId,
      title: AGENT_TAB_GROUP_TITLE
    });
    if (existingGroups.length > 0) {
      return await chrome.tabs.group({
        tabIds: [tab.id],
        groupId: existingGroups[0].id
      });
    }
    const groupId = await chrome.tabs.group({
      tabIds: [tab.id],
      createProperties: { windowId: tab.windowId }
    });
    await chrome.tabGroups.update(groupId, {
      title: AGENT_TAB_GROUP_TITLE,
      color: AGENT_TAB_GROUP_COLOR
    });
    return groupId;
  } catch (_) {
    return tab?.groupId ?? -1;
  }
}

async function ensureOverlayInjected(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content-scripts/agent-overlay.js"]
  });
}

async function simulateFill(tabId, params) {
  const value = String(params.value ?? "");
  const point = await resolvePoint(tabId, params);
  await animateCursorClick(tabId, point);

  // 检查是否为 readonly 或日期选择器（这类控件无法直接用 Input.insertText 写入）
  const [check] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    args: [params.selector || null, params.elementIndex !== undefined ? Number(params.elementIndex) : null],
    func: (sel, idx) => {
      const el = idx !== null ? document.querySelector(`[data-ag-idx="${idx}"]`) : (sel ? document.querySelector(sel) : null);
      if (!el) return { isSpecial: false };
      return { isSpecial: Boolean(el.readOnly || el.closest(".el-date-editor")) };
    }
  });

  if (check?.result?.isSpecial) {
    if (params.selector) {
      await setValueBySelector(tabId, params.selector, value);
    } else if (params.elementIndex !== undefined) {
      await setValueByAxIndex(tabId, params.elementIndex, value);
    }
    return;
  }

  await dispatchMouse(tabId, point, 1);

  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "a",
    code: "KeyA",
    modifiers: 4,
    windowsVirtualKeyCode: 65
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    modifiers: 4,
    windowsVirtualKeyCode: 65
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "a",
    code: "KeyA",
    modifiers: 2,
    windowsVirtualKeyCode: 65
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    modifiers: 2,
    windowsVirtualKeyCode: 65
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    ...KEY_CODES.Backspace
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    ...KEY_CODES.Backspace
  });

  if (value.length > 0) {
    await cdp(tabId, "Input.insertText", { text: value });
  }
}

async function showAgentOverlay(tabId, label, autoHideMs = 0) {
  try {
    await ensureOverlayInjected(tabId);
    await chrome.tabs.sendMessage(tabId, {
      type: "AGENT_OVERLAY_SHOW",
      label,
      autoHideMs
    });
  } catch (_) {
    // 忽略 chrome:// 等受限页面或正在跳转中的标签页
  }
}

async function setTabFaviconBadge(tabId, badge) {
  try {
    await ensureOverlayInjected(tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    await chrome.tabs.sendMessage(tabId, {
      type: "TAB_FAVICON_BADGE",
      badge,
      faviconUrl: tab?.favIconUrl || ""
    });
  } catch (_) {
    // 忽略受限页面或已关闭标签页
  }
}

async function animateCursorClick(tabId, point) {
  if (!point || typeof point.x !== "number" || typeof point.y !== "number") {
    return;
  }
  try {
    await ensureOverlayInjected(tabId);
    await chrome.tabs.sendMessage(tabId, {
      type: "AGENT_CURSOR_CLICK",
      x: point.x,
      y: point.y
    });
    await new Promise((resolve) => setTimeout(resolve, 260));
  } catch (_) {
    // 忽略注入失败
  }
}

async function handleMethod(method, params = {}, ctx = {}) {
  await checkConfirmation(method, params);

  switch (method) {
    case "system.ping":
      return { ok: true, extensionId: chrome.runtime.id, source: ctx.source || "unknown" };

    case "nativeHost.connect": {
      ensureNativePort();
      return { connected: true, hostName: NATIVE_HOST_NAME };
    }

    case "nativeHost.status": {
      if (!nativePort) {
        return { connected: false, hostName: NATIVE_HOST_NAME };
      }
      return { connected: true, hostName: NATIVE_HOST_NAME };
    }

    case "tabs.list": {
      const tabs = await chrome.tabs.query({});
      return tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        url: tab.url,
        windowId: tab.windowId,
        active: tab.active,
        groupId: tab.groupId
      }));
    }

    case "tabs.create": {
      const tab = await chrome.tabs.create({
        url: params.url || "about:blank",
        active: params.active ?? false,
        windowId: params.windowId
      });
      await muteTabIfBackground(tab);
      const groupId = await ensureTabInAgentGroup(tab);
      const readyTab = await waitForTabReady(tab.id);
      await showAgentOverlay(readyTab.id, "Antigravity 正在打开页面");
      await setTabFaviconBadge(readyTab.id, params.keep ? "deliverable" : "active");
      await chrome.storage.session.set({
        [`tab:${readyTab.id}`]: {
          agentOwned: true,
          createdAt: new Date().toISOString(),
          status: params.keep ? "deliverable" : "active"
        }
      });
      return {
        id: readyTab.id,
        tabId: readyTab.id,
        url: readyTab.url,
        title: readyTab.title,
        windowId: readyTab.windowId,
        groupId,
        ready: readyTab.status === "complete"
      };
    }

    case "tabs.goto": {
      if (typeof params.tabId !== "number") {
        throw rpcError("INVALID_TAB_ID", "tabId 必须是数字。");
      }
      const targetTab = await getTab(params.tabId);
      await ensureTabInAgentGroup(targetTab);
      await chrome.tabs.update(params.tabId, { url: params.url });
      const readyTab = await waitForTabReady(params.tabId);
      await showAgentOverlay(readyTab.id, "Antigravity 正在访问页面");
      await setTabFaviconBadge(readyTab.id, "active");
      return {
        tabId: readyTab.id,
        url: readyTab.url,
        title: readyTab.title,
        ready: readyTab.status === "complete"
      };
    }

    case "tabs.close": {
      autoMutedTabs.delete(params.tabId);
      await chrome.tabs.remove(params.tabId);
      await chrome.storage.session.remove(`tab:${params.tabId}`);
      await detach(params.tabId);
      return { closed: true, tabId: params.tabId };
    }

    case "tabs.endTurn": {
      const sessionData = await chrome.storage.session.get(null);
      const closedTabIds = [];
      const detachedTabIds = [];
      for (const [key, meta] of Object.entries(sessionData)) {
        if (!key.startsWith("tab:") || !meta?.agentOwned) {
          continue;
        }
        const tabId = Number(key.slice(4));
        if (!Number.isInteger(tabId)) {
          continue;
        }
        if (meta.status === "deliverable" || meta.status === "handoff") {
          await detach(tabId).catch(() => {});
          await unmuteTabIfAutoMuted(tabId);
          detachedTabIds.push(tabId);
        } else {
          autoMutedTabs.delete(tabId);
          await chrome.tabs.remove(tabId).catch(() => {});
          await chrome.storage.session.remove(key).catch(() => {});
          await detach(tabId).catch(() => {});
          closedTabIds.push(tabId);
        }
      }
      for (const tabId of [...attachedTabs]) {
        if (!detachedTabIds.includes(tabId) && !closedTabIds.includes(tabId)) {
          await detach(tabId).catch(() => {});
          detachedTabIds.push(tabId);
        }
      }
      return { closedTabIds, detachedTabIds };
    }

    case "tabs.markDeliverable": {
      await chrome.storage.session.set({
        [`tab:${params.tabId}`]: {
          agentOwned: true,
          status: "deliverable",
          updatedAt: new Date().toISOString()
        }
      });
      await setTabFaviconBadge(params.tabId, "deliverable");
      return { tabId: params.tabId, status: "deliverable" };
    }

    case "tabs.markHandoff": {
      await chrome.storage.session.set({
        [`tab:${params.tabId}`]: {
          agentOwned: true,
          status: "handoff",
          updatedAt: new Date().toISOString()
        }
      });
      await setTabFaviconBadge(params.tabId, "handoff");
      return { tabId: params.tabId, status: "handoff" };
    }

    case "page.read": {
      const tab = await getTab(params.tabId);
      await ensureTabInAgentGroup(tab);
      await showAgentOverlay(tab.id, "Antigravity 正在读取页面");
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "ISOLATED",
        func: () => ({
          title: document.title,
          url: location.href,
          text: document.body?.innerText?.slice(0, 50000) || ""
        })
      });
      return result.result;
    }

    case "page.screenshot": {
      const tab = await getTab(params.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: params.format || "png",
        quality: params.quality
      });
      return { tabId: tab.id, dataUrl };
    }

    case "page.axState": {
      const tab = await getTab(params.tabId);
      await ensureTabInAgentGroup(tab);
      await showAgentOverlay(tab.id, "Antigravity 正在分析页面元素");
      await setTabFaviconBadge(tab.id, "active");
      return handleAxState(params.tabId);
    }

    case "page.click":
    case "page.locator.click": {
      const tab = await getTab(params.tabId);
      await ensureTabInAgentGroup(tab);
      await showAgentOverlay(tab.id, "Antigravity 正在点击元素");
      await setTabFaviconBadge(tab.id, "active");
      const point = await resolvePoint(tab.id, params);
      await animateCursorClick(tab.id, point);
      await dispatchMouse(tab.id, point, params.clickCount || 1);
      return { tabId: tab.id, clicked: true, point };
    }

    case "page.fill":
    case "page.locator.fill": {
      const tab = await getTab(params.tabId);
      await ensureTabInAgentGroup(tab);
      await showAgentOverlay(tab.id, "Antigravity 正在填写内容");
      await setTabFaviconBadge(tab.id, "active");
      if (params.simulate === true) {
        await simulateFill(tab.id, params);
      } else if (params.selector) {
        await setValueBySelector(tab.id, params.selector, String(params.value ?? ""));
      } else if (params.elementIndex !== undefined) {
        await setValueByAxIndex(tab.id, params.elementIndex, String(params.value ?? ""));
      } else {
        throw rpcError("MISSING_TARGET", "必须提供 selector 或 elementIndex。");
      }
      return { tabId: tab.id, filled: true };
    }

    case "page.press": {
      const tab = await getTab(params.tabId);
      await ensureTabInAgentGroup(tab);
      await showAgentOverlay(tab.id, "Antigravity 正在输入按键");
      if (params.text) {
        await cdp(tab.id, "Input.insertText", { text: String(params.text) });
        return { tabId: tab.id, insertedText: true };
      }
      const definition = KEY_CODES[params.key];
      if (!definition) {
        throw rpcError("UNSUPPORTED_KEY", `暂不支持按键: ${params.key}`);
      }
      await cdp(tab.id, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...definition });
      await cdp(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", ...definition });
      return { tabId: tab.id, pressed: params.key };
    }

    case "page.evaluate": {
      const tab = await getTab(params.tabId);
      const response = await cdp(tab.id, "Runtime.evaluate", {
        expression: String(params.expression || ""),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true
      });
      if (response.exceptionDetails) {
        throw rpcError(
          "EVALUATION_FAILED",
          response.exceptionDetails.text || "页面脚本执行失败。",
          response.exceptionDetails
        );
      }
      return { tabId: tab.id, value: response.result?.value ?? null };
    }

    case "page.upload": {
      const tab = await getTab(params.tabId);
      await ensureTabInAgentGroup(tab);
      await showAgentOverlay(tab.id, "Antigravity 正在上传文件");
      const files = Array.isArray(params.files) ? params.files : [String(params.file || "")];
      const selector = params.selector || 'input[type="file"]';
      const doc = await cdp(tab.id, "DOM.getDocument", { depth: -1 });
      const node = await cdp(tab.id, "DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector
      });
      if (!node?.nodeId) {
        throw rpcError("ELEMENT_NOT_FOUND", `未找到文件输入框: ${selector}`);
      }
      await cdp(tab.id, "DOM.setFileInputFiles", {
        nodeId: node.nodeId,
        files
      });
      return { tabId: tab.id, uploaded: true, files };
    }

    case "page.overlay.show": {
      const tab = await getTab(params.tabId);
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content-scripts/agent-overlay.js"]
      });
      await chrome.tabs.sendMessage(tab.id, {
        type: "AGENT_OVERLAY_SHOW",
        label: params.label || "Antigravity agent"
      });
      return { tabId: tab.id, overlay: true };
    }

    case "page.overlay.hide": {
      const tab = await getTab(params.tabId);
      await chrome.tabs.sendMessage(tab.id, { type: "AGENT_OVERLAY_HIDE" });
      return { tabId: tab.id, overlay: false };
    }

    case "cdp.attach": {
      const tab = await getTab(params.tabId);
      await cdp(tab.id, "Runtime.enable");
      return { tabId: tab.id, attached: true };
    }

    case "cdp.detach":
      return detach(params.tabId);

    case "cdp.command": {
      const tab = await getTab(params.tabId);
      return cdp(tab.id, String(params.method), params.params || {});
    }

    case "audit.list": {
      const stored = await chrome.storage.session.get("antigravityAuditLog");
      return stored.antigravityAuditLog || [];
    }

    default:
      throw rpcError("METHOD_NOT_FOUND", `未知方法: ${method}`);
  }
}

async function dispatch(message, ctx = {}) {
  const requestId = message?.id ?? null;
  try {
    if (!message || typeof message.method !== "string") {
      throw rpcError("INVALID_REQUEST", "请求必须包含 method 字段。");
    }
    const result = await handleMethod(message.method, message.params || {}, ctx);
    await audit(message.method, "ok", { source: ctx.source, requestId });
    return { jsonrpc: "2.0", id: requestId, result };
  } catch (error) {
    await audit(message?.method || "unknown", "error", {
      source: ctx.source,
      requestId,
      code: error.code || "INTERNAL_ERROR"
    });
    return {
      jsonrpc: "2.0",
      id: requestId,
      error: {
        code: error.code || "INTERNAL_ERROR",
        message: error.message || String(error),
        details: error.details
      }
    };
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(NATIVE_RECONNECT_ALARM, { periodInMinutes: 0.5 });
  chrome.contextMenus.create({
    id: "open-antigravity-browser-bridge",
    title: "Open Antigravity Browser Bridge",
    contexts: ["action", "page"]
  });
  reconnectNative();
});

chrome.runtime.onStartup.addListener(reconnectNative);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === NATIVE_RECONNECT_ALARM) {
    reconnectNative();
  }
});

function scheduleNativeReconnect() {
  if (nativePort || reconnectTimer) {
    return;
  }
  const delayMs = Math.min(30000, 1000 * Math.pow(2, Math.min(reconnectAttempts, 5)));
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectNative();
  }, delayMs);
}

function reconnectNative() {
  if (nativePort) {
    return;
  }
  try {
    ensureNativePort();
  } catch (_) {
    chrome.runtime.lastError;
    scheduleNativeReconnect();
  }
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  unmuteTabIfAutoMuted(tabId).catch(() => {});
  chrome.storage.session.get(`tab:${tabId}`).then((stored) => {
    const meta = stored?.[`tab:${tabId}`];
    if (meta && (meta.status === "deliverable" || meta.status === "handoff")) {
      setTabFaviconBadge(tabId, null).catch(() => {});
    }
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  autoMutedTabs.delete(tabId);
  attachedTabs.delete(tabId);
  axCache.delete(tabId);
  const timer = detachTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    detachTimers.delete(tabId);
  }
  chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  if (autoMutedTabs.delete(removedTabId)) {
    autoMutedTabs.add(addedTabId);
  }
  if (attachedTabs.delete(removedTabId)) {
    attachedTabs.add(addedTabId);
  }
  if (axCache.has(removedTabId)) {
    axCache.set(addedTabId, axCache.get(removedTabId));
    axCache.delete(removedTabId);
  }
  const timer = detachTimers.get(removedTabId);
  if (timer) {
    clearTimeout(timer);
    detachTimers.delete(removedTabId);
    scheduleAutoDetach(addedTabId);
  }
  chrome.storage.session.get(`tab:${removedTabId}`).then((stored) => {
    const meta = stored?.[`tab:${removedTabId}`];
    if (meta) {
      chrome.storage.session.set({ [`tab:${addedTabId}`]: meta }).catch(() => {});
      chrome.storage.session.remove(`tab:${removedTabId}`).catch(() => {});
    }
  }).catch(() => {});
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "open-antigravity-browser-bridge" && tab?.id) {
    chrome.sidePanel.open({ tabId: tab.id });
  }
});

chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ tabId: tab.id });
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "antigravity-panel") {
    return;
  }
  panelPorts.add(port);
  port.postMessage({
    jsonrpc: "2.0",
    method: "panel.connected",
    params: { extensionId: chrome.runtime.id }
  });
  port.onMessage.addListener(async (message) => {
    const response = await dispatch(message, { source: "panel" });
    try {
      port.postMessage(response);
    } catch (_) {
      panelPorts.delete(port);
    }
  });
  port.onDisconnect.addListener(() => panelPorts.delete(port));
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId !== undefined) {
    attachedTabs.delete(source.tabId);
    axCache.delete(source.tabId);
  }
  broadcast({
    jsonrpc: "2.0",
    method: "cdp.detached",
    params: { source, reason }
  });
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) {
    return;
  }
  broadcast({
    jsonrpc: "2.0",
    method: "cdp.event",
    params: { tabId: source.tabId, method, params }
  });
});

reconnectNative();
