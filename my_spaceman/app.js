(() => {
  "use strict";

  const video = document.getElementById("game-video");
  const hotspotsLayer = document.getElementById("hotspots-layer");
  const resetZone = document.getElementById("reset-zone");
  const trainingZone = document.getElementById("training-zone");
  const trainingHud = document.getElementById("training-hud");
  const hudMode = document.getElementById("hud-mode");
  const hudTime = document.getElementById("hud-time");
  const hudState = document.getElementById("hud-state");
  const hudCue = document.getElementById("hud-cue");

  let config = null;
  let effectiveMode = "slot_tap"; // "slot_tap" | "crash_live"
  let checkpoints = [0.0];
  let checkpointIdx = 0;
  let hapticCues = [];
  let firedCues = new Set();

  let state = "loading"; // "loading" | "waiting" | "playing" | "ended"
  let videoReady = false;
  let blobUrl = null;
  let rafId = null;
  let wakeLock = null;
  let trainingMode = false;

  // Register Service Worker scoped strictly to this game folder
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
    });
  }

  function vibrate(ms) {
    try {
      if (navigator.vibrate) navigator.vibrate(ms);
    } catch (_) {}
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    } catch (_) {}
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      requestWakeLock();
    }
  });

  // Sync hotspots-layer to exact rendered frame of 720x1600 video (works for cover & contain)
  function syncHotspotsLayer() {
    if (!config) return;
    const vw = (config.video_size && config.video_size.width) || video.videoWidth || 720;
    const vh = (config.video_size && config.video_size.height) || video.videoHeight || 1600;
    const rect = video.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const videoAspect = vw / vh;
    const boxAspect = rect.width / rect.height;
    const fit = config.video_fit || "cover";

    let renderW, renderH, offsetX, offsetY;
    if (fit === "contain") {
      if (boxAspect > videoAspect) {
        renderH = rect.height;
        renderW = renderH * videoAspect;
      } else {
        renderW = rect.width;
        renderH = renderW / videoAspect;
      }
    } else {
      // cover
      if (boxAspect > videoAspect) {
        renderW = rect.width;
        renderH = renderW / videoAspect;
      } else {
        renderH = rect.height;
        renderW = renderH * videoAspect;
      }
    }
    offsetX = (rect.width - renderW) / 2;
    offsetY = (rect.height - renderH) / 2;

    hotspotsLayer.style.left = `${offsetX}px`;
    hotspotsLayer.style.top = `${offsetY}px`;
    hotspotsLayer.style.width = `${renderW}px`;
    hotspotsLayer.style.height = `${renderH}px`;
  }

  window.addEventListener("resize", syncHotspotsLayer);
  window.addEventListener("orientationchange", syncHotspotsLayer);

  function normalizeHapticCues(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item, idx) => {
        if (typeof item === "number") {
          return { id: idx, time: item, duration: 40, label: "CUE" };
        }
        return {
          id: idx,
          time: Number(item.time),
          duration: Number(item.duration || 40),
          label: item.label || "CUE"
        };
      })
      .filter((c) => Number.isFinite(c.time))
      .sort((a, b) => a.time - b.time);
  }

  function renderHotspots() {
    hotspotsLayer.innerHTML = "";
    const list = (config && config.hotspots) || [];
    for (const hs of list) {
      const el = document.createElement("div");
      el.className = "hotspot" + (hs.shape === "circle" ? " hotspot-circle" : "");
      el.dataset.action = hs.action || "trigger";
      el.style.left = `${hs.x}%`;
      el.style.top = `${hs.y}%`;
      el.style.width = `${hs.w}%`;
      el.style.height = `${hs.h}%`;

      const lbl = document.createElement("span");
      lbl.className = "hotspot-label";
      lbl.textContent = hs.label || hs.action || "TAP";
      el.appendChild(lbl);

      el.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        requestWakeLock();
        onHotspotTap(hs, el);
      });

      hotspotsLayer.appendChild(el);
    }
  }

  function flashHotspot(el) {
    if (!trainingMode) return;
    el.classList.add("hotspot-flash");
    setTimeout(() => el.classList.remove("hotspot-flash"), 180);
  }

  function onHotspotTap(hs, el) {
    if (!videoReady) return;
    const action = hs.action || "trigger";

    // In crash_live, ignore non-start hotspots like visual-only cashout marker while playing
    if (effectiveMode === "crash_live" && action === "cashout_hint") {
      flashHotspot(el);
      return;
    }

    if (state !== "waiting") return;
    flashHotspot(el);

    if (effectiveMode === "slot_tap") {
      // Advance to next checkpoint (or end of video)
      checkpointIdx += 1;
      state = "playing";
      const playPromise = video.play();
      if (playPromise && playPromise.catch) playPromise.catch(() => {});
      startLoop();
    } else {
      // crash_live: continuous playback from 0.0 to end
      state = "playing";
      const playPromise = video.play();
      if (playPromise && playPromise.catch) playPromise.catch(() => {});
      startLoop();
    }
    updateHud();
  }

  function resetToStart(withHaptic = true) {
    if (!videoReady) return;
    stopLoop();
    video.pause();
    checkpointIdx = 0;
    firedCues.clear();
    const startT = checkpoints.length > 0 ? checkpoints[0] : 0.0;
    video.currentTime = startT;
    state = "waiting";
    if (withHaptic) vibrate(20);
    updateHud();
  }

  function startLoop() {
    stopLoop();
    const tick = () => {
      if (state !== "playing") {
        rafId = null;
        return;
      }

      const t = video.currentTime;

      // 1. Check checkpoints in slot_tap mode
      if (effectiveMode === "slot_tap" && checkpointIdx < checkpoints.length) {
        const target = checkpoints[checkpointIdx];
        if (t >= target - 0.015) {
          video.pause();
          video.currentTime = target;
          state = "waiting";
          updateHud();
          rafId = null;
          return;
        }
      }

      // 2. Check haptic cues (crash_live or optional cues)
      for (const cue of hapticCues) {
        if (!firedCues.has(cue.id) && t >= cue.time) {
          firedCues.add(cue.id);
          vibrate(cue.duration);
        }
      }

      updateHud();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  video.addEventListener("ended", () => {
    stopLoop();
    state = "ended";
    updateHud();
  });

  function updateHud() {
    if (!trainingMode) return;
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    hudMode.textContent = `${(config && config.mode) || effectiveMode}`.toUpperCase();
    hudTime.textContent = `${t.toFixed(2)}s`;

    if (effectiveMode === "slot_tap") {
      const nextCp =
        checkpointIdx < checkpoints.length ? `CP ${checkpointIdx + 1}/${checkpoints.length}` : "FINAL";
      hudState.textContent = `${state.toUpperCase()} (${nextCp})`;
    } else {
      hudState.textContent = state.toUpperCase();
    }

    // Countdown to next upcoming haptic cue
    const upcoming = hapticCues.find((c) => !firedCues.has(c.id) && c.time >= t);
    if (upcoming) {
      const dt = Math.max(0, upcoming.time - t);
      hudCue.textContent = `${upcoming.label} -${dt.toFixed(2)}s`;
    } else if (hapticCues.length > 0) {
      hudCue.textContent = "CUE DONE";
    } else {
      hudCue.textContent = "";
    }
  }

  // Hidden Gesture 1: Hold >= 800ms in top-left (15% x 10%) -> instant reset
  let resetTimer = null;
  function clearResetTimer() {
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  }

  resetZone.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    requestWakeLock();
    clearResetTimer();
    resetTimer = setTimeout(() => {
      resetTimer = null;
      resetToStart(true);
    }, 800);
  });

  ["pointerup", "pointercancel", "pointerleave"].forEach((evt) => {
    resetZone.addEventListener(evt, clearResetTimer);
  });

  // Hidden Gesture 2: Triple quick tap in top-right (15% x 10%) -> toggle Training Mode
  let tapTimes = [];
  trainingZone.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    requestWakeLock();
    const now = performance.now();
    tapTimes = tapTimes.filter((ts) => now - ts <= 700);
    tapTimes.push(now);
    if (tapTimes.length >= 3) {
      tapTimes = [];
      trainingMode = !trainingMode;
      document.body.classList.toggle("training-on", trainingMode);
      trainingHud.classList.toggle("hidden", !trainingMode);
      vibrate(trainingMode ? [15, 30, 15] : 15);
      updateHud();
    }
  });

  // Load video as Blob URL for zero-latency seeking & no 206 Partial Content bugs
  async function loadVideoBlob() {
    const resp = await fetch("./video.mp4");
    if (!resp.ok) throw new Error(`Failed to fetch video.mp4: ${resp.status}`);
    const blob = await resp.blob();
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl = URL.createObjectURL(blob);

    return new Promise((resolve, reject) => {
      const onReady = () => {
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = (err) => {
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("error", onErr);
        reject(err);
      };
      video.addEventListener("loadeddata", onReady);
      video.addEventListener("error", onErr);
      video.src = blobUrl;
      video.load();
    });
  }

  async function init() {
    try {
      const cfgResp = await fetch("./config.json");
      config = await cfgResp.json();

      if (config.video_fit === "contain") {
        video.classList.add("fit-contain");
      }

      checkpoints = Array.isArray(config.checkpoints) && config.checkpoints.length > 0
        ? config.checkpoints.map(Number)
        : [0.0];
      hapticCues = normalizeHapticCues(config.haptic_cues);

      const mode = config.mode || "slot_tap";
      if (mode === "arcade_step") {
        effectiveMode = checkpoints.length > 1 ? "slot_tap" : "crash_live";
      } else {
        effectiveMode = mode === "crash_live" ? "crash_live" : "slot_tap";
      }

      renderHotspots();
      syncHotspotsLayer();

      await loadVideoBlob();
      videoReady = true;
      syncHotspotsLayer();
      resetToStart(false);

      // Expose read-only diagnostics for automated verification
      window.__PWA_DEBUG__ = {
        getState: () => ({
          gameId: config.game_id,
          mode: config.mode,
          effectiveMode,
          state,
          videoReady,
          isBlobUrl: video.src.startsWith("blob:"),
          currentTime: video.currentTime,
          checkpointIdx,
          checkpoints,
          trainingMode
        })
      };
    } catch (err) {
      console.error("[PWA] Init failed:", err);
      state = "error";
    }
  }

  init();
})();
