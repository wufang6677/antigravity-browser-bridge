const methodSelect = document.querySelector("#method");
const paramsInput = document.querySelector("#params");
const output = document.querySelector("#output");
const status = document.querySelector("#status");
const confirmed = document.querySelector("#confirmed");
const sendButton = document.querySelector("#send");
const tabsButton = document.querySelector("#tabs");
const clearButton = document.querySelector("#clear");

let nextId = 1;
let port = null;
const pendingBackgroundRequests = new Map();

function connect() {
  port = chrome.runtime.connect({ name: "antigravity-panel" });
  status.textContent = "Connected";

  port.onMessage.addListener((message) => {
    if (message.id !== undefined && pendingBackgroundRequests.has(message.id)) {
      const resolve = pendingBackgroundRequests.get(message.id);
      pendingBackgroundRequests.delete(message.id);
      resolve(message);
      return;
    }
    if (message.method === "panel.connected") {
      return;
    }
    if (message.method === "native.status") {
      status.textContent = message.params?.connected
        ? "Native connected"
        : "Native unavailable";
      return;
    }
    if (message.method === "cdp.detached") {
      output.textContent += "\n\nCDP detached: " + JSON.stringify(message.params, null, 2);
      return;
    }
    if (message.method === "cdp.event") {
      return;
    }
    output.textContent = JSON.stringify(message, null, 2);
  });

  port.onDisconnect.addListener(() => {
    status.textContent = "Disconnected";
    setTimeout(connect, 800);
  });
}

function dispatchToBackground(message) {
  return new Promise((resolve, reject) => {
    if (!port) {
      reject(new Error("Panel is not connected."));
      return;
    }
    const id = message.id ?? `native-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
    const timer = setTimeout(() => {
      pendingBackgroundRequests.delete(id);
      reject(new Error("Background request timed out."));
    }, 30000);
    pendingBackgroundRequests.set(id, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    port.postMessage({ ...message, id });
  });
}

function send(method, params) {
  if (!port) {
    output.textContent = "Panel is not connected.";
    return;
  }
  const request = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params
  };
  if (confirmed.checked) {
    request.params.confirmed = true;
  }
  output.textContent = "Request:\n" + JSON.stringify(request, null, 2);
  port.postMessage(request);
}

sendButton.addEventListener("click", () => {
  let params;
  try {
    params = JSON.parse(paramsInput.value || "{}");
  } catch (error) {
    output.textContent = "Invalid JSON: " + error.message;
    return;
  }
  send(methodSelect.value, params);
});

tabsButton.addEventListener("click", () => {
  methodSelect.value = "tabs.list";
  paramsInput.value = "{}";
  send("tabs.list", {});
});

clearButton.addEventListener("click", () => {
  output.textContent = "Ready.";
});

methodSelect.addEventListener("change", () => {
  const defaults = {
    "tabs.create": { url: "https://github.com", active: false, keep: true },
    "tabs.goto": { tabId: 0, url: "https://example.com" },
    "tabs.close": { tabId: 0, agentOwned: false },
    "tabs.markDeliverable": { tabId: 0 },
    "tabs.markHandoff": { tabId: 0 },
    "page.read": { tabId: 0 },
    "page.screenshot": { tabId: 0, format: "png" },
    "page.axState": { tabId: 0 },
    "page.click": { tabId: 0, selector: "body" },
    "page.fill": { tabId: 0, selector: "input", value: "test", sensitive: false },
    "page.press": { tabId: 0, key: "Enter" },
    "page.evaluate": { tabId: 0, expression: "document.title" },
    "page.overlay.show": { tabId: 0, label: "Antigravity agent" },
    "page.overlay.hide": { tabId: 0 },
    "cdp.attach": { tabId: 0 },
    "cdp.detach": { tabId: 0 },
    "cdp.command": { tabId: 0, method: "Runtime.evaluate", params: { expression: "location.href", returnByValue: true } }
  };
  paramsInput.value = JSON.stringify(defaults[methodSelect.value] || {}, null, 2);
});

connect();
