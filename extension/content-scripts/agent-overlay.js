(() => {
  if (window.__antigravityOverlayLoaded) {
    return;
  }
  window.__antigravityOverlayLoaded = true;

  const ROOT_ID = "antigravity-agent-overlay-root";
  const FRAME_ID = "antigravity-agent-frame";
  const CURSOR_ID = "antigravity-agent-cursor";

  let shadow = null;
  let hostObserver = null;
  let overlayActive = false;
  let hideTimer = null;
  let cursorHideTimer = null;

  // --- 60fps 阻尼弹簧物理光标状态 ---
  const springState = {
    x: Math.round(window.innerWidth / 2),
    y: Math.round(window.innerHeight / 2),
    vx: 0,
    vy: 0,
    targetX: Math.round(window.innerWidth / 2),
    targetY: Math.round(window.innerHeight / 2),
    scale: 1,
    vScale: 0,
    targetScale: 1,
    angle: 0,
    vAngle: 0,
    rafId: null,
    lastTs: 0,
    visible: false
  };

  function stepSpring(value, velocity, target, response, dampingFraction, dt) {
    const omega = (2 * Math.PI) / Math.max(0.05, response);
    const zeta = dampingFraction;
    const x = value - target;
    const accel = -omega * omega * x - 2 * zeta * omega * velocity;
    const nextVel = velocity + accel * dt;
    const nextVal = value + nextVel * dt;
    return [nextVal, nextVel];
  }

  function ensureRoot() {
    let host = document.getElementById(ROOT_ID);
    if (host && shadow && host.isConnected) {
      return shadow;
    }

    if (host && host.dataset.agOverlayRoot === "true") {
      host.remove();
    }

    const parent = document.documentElement;
    if (!parent) {
      return null;
    }

    host = document.createElement("div");
    host.id = ROOT_ID;
    host.dataset.agOverlayRoot = "true";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";

    shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
      }
      @keyframes antigravity-ripple {
        0% { transform: translate(-50%, -50%) scale(0.25); opacity: 0.95; }
        100% { transform: translate(-50%, -50%) scale(2.1); opacity: 0; }
      }
      #${FRAME_ID} {
        position: fixed;
        inset: 0;
        pointer-events: none;
        box-shadow: inset 0 0 0 3px rgba(59, 130, 246, 0.78);
        transition: opacity 180ms ease;
      }
      #${CURSOR_ID} {
        position: fixed;
        left: 0;
        top: 0;
        pointer-events: none;
        will-change: transform, opacity;
        transform-origin: 4px 3px;
        transition: opacity 180ms ease;
      }
      .ag-ripple {
        position: fixed;
        width: 30px;
        height: 30px;
        border-radius: 50%;
        border: 2.5px solid #3b82f6;
        background: rgba(59, 130, 246, 0.22);
        pointer-events: none;
        animation: antigravity-ripple 420ms ease-out forwards;
      }
    `;
    shadow.appendChild(style);
    parent.appendChild(host);

    if (!hostObserver) {
      hostObserver = new MutationObserver(() => {
        if (!overlayActive) {
          return;
        }
        const current = document.getElementById(ROOT_ID);
        if (!current || !current.isConnected) {
          ensureRoot();
          if (overlayActive) {
            ensureFrame();
          }
        }
      });
      hostObserver.observe(parent, { childList: true });
    }

    return shadow;
  }

  function ensureFrame() {
    const root = ensureRoot();
    if (!root) {
      return null;
    }
    let frame = root.getElementById(FRAME_ID);
    if (!frame) {
      frame = document.createElement("div");
      frame.id = FRAME_ID;
      root.appendChild(frame);
    }
    return frame;
  }

  function removeOverlay() {
    overlayActive = false;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (shadow) {
      shadow.getElementById(FRAME_ID)?.remove();
    }
  }

  function showOverlay(_label, autoHideMs) {
    overlayActive = true;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    ensureFrame();

    if (typeof autoHideMs === "number" && autoHideMs > 0) {
      hideTimer = setTimeout(() => {
        removeOverlay();
      }, autoHideMs);
    }
  }

  function ensureCursor() {
    const root = ensureRoot();
    if (!root) {
      return null;
    }
    let cursor = root.getElementById(CURSOR_ID);
    if (!cursor) {
      cursor = document.createElement("div");
      cursor.id = CURSOR_ID;
      cursor.style.opacity = "0";
      cursor.innerHTML = [
        '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" style="filter:drop-shadow(0 0 6px rgba(37,99,235,0.85)) drop-shadow(0 0 14px rgba(59,130,246,0.45))">',
        '<path d="M4 3L19 11.5L12.2 13.6L9.5 20L4 3Z" fill="#2563EB" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>',
        "</svg>"
      ].join("");
      root.appendChild(cursor);
    }
    return cursor;
  }

  function runSpringLoop(ts) {
    springState.rafId = null;
    const cursor = ensureCursor();
    if (!cursor) {
      return;
    }

    const rawDt = springState.lastTs ? (ts - springState.lastTs) / 1000 : 1 / 60;
    springState.lastTs = ts;
    const dt = Math.min(0.05, Math.max(0.004, rawDt));

    const [nx, nvx] = stepSpring(springState.x, springState.vx, springState.targetX, 0.22, 0.86, dt);
    const [ny, nvy] = stepSpring(springState.y, springState.vy, springState.targetY, 0.22, 0.86, dt);
    springState.x = nx;
    springState.vx = nvx;
    springState.y = ny;
    springState.vy = nvy;

    // 根据横向速度产生轻微物理倾角，速度回落时自动回正
    const targetAngle = Math.max(-18, Math.min(18, nvx * 0.015));
    const [nAngle, nvAngle] = stepSpring(springState.angle, springState.vAngle, targetAngle, 0.16, 0.84, dt);
    springState.angle = nAngle;
    springState.vAngle = nvAngle;

    const [nScale, nvScale] = stepSpring(springState.scale, springState.vScale, springState.targetScale, 0.14, 0.8, dt);
    springState.scale = nScale;
    springState.vScale = nvScale;

    cursor.style.transform = `translate3d(${nx.toFixed(2)}px,${ny.toFixed(2)}px,0) rotate(${nAngle.toFixed(2)}deg) scale(${nScale.toFixed(3)})`;

    const settled =
      Math.abs(nx - springState.targetX) < 0.25 &&
      Math.abs(ny - springState.targetY) < 0.25 &&
      Math.abs(nvx) < 1 &&
      Math.abs(nvy) < 1 &&
      Math.abs(nAngle) < 0.2 &&
      Math.abs(nScale - springState.targetScale) < 0.005;

    if (!settled) {
      springState.rafId = requestAnimationFrame(runSpringLoop);
    } else {
      springState.lastTs = 0;
    }
  }

  function animateClick(x, y) {
    const cursor = ensureCursor();
    if (!cursor) {
      return;
    }
    cursor.style.opacity = "1";
    springState.visible = true;
    springState.targetX = x;
    springState.targetY = y;

    if (springState.rafId === null) {
      springState.lastTs = 0;
      springState.rafId = requestAnimationFrame(runSpringLoop);
    }

    if (cursorHideTimer) {
      clearTimeout(cursorHideTimer);
    }
    cursorHideTimer = setTimeout(() => {
      const el = shadow?.getElementById(CURSOR_ID);
      if (el) {
        el.style.opacity = "0";
      }
      springState.visible = false;
    }, 3500);

    // 到达目标附近时触发按压回弹与波纹
    setTimeout(() => {
      springState.targetScale = 0.84;
      if (springState.rafId === null) {
        springState.lastTs = 0;
        springState.rafId = requestAnimationFrame(runSpringLoop);
      }
      setTimeout(() => {
        springState.targetScale = 1;
        if (springState.rafId === null) {
          springState.lastTs = 0;
          springState.rafId = requestAnimationFrame(runSpringLoop);
        }
      }, 110);

      const root = ensureRoot();
      if (!root) {
        return;
      }
      const ripple = document.createElement("div");
      ripple.className = "ag-ripple";
      ripple.style.left = `${x}px`;
      ripple.style.top = `${y}px`;
      root.appendChild(ripple);
      setTimeout(() => ripple.remove(), 450);
    }, 240);
  }

  // --- Favicon 状态角标（绿点 deliverable / 黄点 handoff / 蓝点 active） ---
  const BADGE_ATTR = "data-ag-favicon-badge";
  const ICON_SELECTOR = 'link[rel~="icon"], link[rel="shortcut icon"]';

  function buildBadgedFaviconUrl(badge, baseHref) {
    const colorMap = {
      active: "#3b82f6",
      deliverable: "#22c55e",
      handoff: "#facc15"
    };
    const dotColor = colorMap[badge] || "#3b82f6";
    const safeHref = String(baseHref || "")
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    const imageTag = safeHref
      ? `<image href="${safeHref}" width="32" height="32"${badge === "active" ? ' opacity="0.45"' : ""} />`
      : `<rect width="32" height="32" rx="7" fill="#1e293b"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${BADGE_ATTR}="true" width="32" height="32" viewBox="0 0 32 32">${imageTag}<circle cx="24" cy="24" r="7" fill="${dotColor}" stroke="#ffffff" stroke-width="2"/></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }

  function restoreFaviconBadge() {
    const links = document.querySelectorAll(`link[${BADGE_ATTR}="true"]`);
    for (const link of links) {
      const created = link.dataset.agFaviconCreated === "true";
      const orig = link.dataset.agOriginalFaviconHref;
      delete link.dataset.agFaviconCreated;
      delete link.dataset.agOriginalFaviconHref;
      link.removeAttribute(BADGE_ATTR);
      if (created) {
        link.remove();
      } else if (orig) {
        link.href = orig;
      } else {
        link.removeAttribute("href");
      }
    }
  }

  function applyFaviconBadge(badge, fallbackFaviconUrl) {
    if (!badge) {
      restoreFaviconBadge();
      return;
    }
    const existing = [...document.querySelectorAll(ICON_SELECTOR)];
    if (existing.length === 0) {
      const link = document.createElement("link");
      link.rel = "icon";
      link.dataset.agFaviconCreated = "true";
      link.setAttribute(BADGE_ATTR, "true");
      link.href = buildBadgedFaviconUrl(badge, fallbackFaviconUrl || "");
      (document.head || document.documentElement).appendChild(link);
      return;
    }
    for (const link of existing) {
      if (!link.hasAttribute(BADGE_ATTR)) {
        const orig = link.getAttribute("href");
        if (orig) {
          link.dataset.agOriginalFaviconHref = orig;
        }
      }
      const base = link.dataset.agOriginalFaviconHref || fallbackFaviconUrl || "";
      link.setAttribute(BADGE_ATTR, "true");
      link.href = buildBadgedFaviconUrl(badge, base);
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "AGENT_OVERLAY_SHOW") {
      showOverlay(message.label, message.autoHideMs);
      return;
    }
    if (message?.type === "AGENT_OVERLAY_HIDE") {
      removeOverlay();
      return;
    }
    if (message?.type === "AGENT_CURSOR_CLICK" && typeof message.x === "number" && typeof message.y === "number") {
      animateClick(message.x, message.y);
      return;
    }
    if (message?.type === "TAB_FAVICON_BADGE") {
      applyFaviconBadge(message.badge || null, message.faviconUrl || "");
    }
  });
})();
