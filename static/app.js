(() => {
  const CHUNK_SIZE = 4 * 1024 * 1024;
  const SEGMENT_LEN = 30;
  const WF_BARS = 32;

  const state = {
    token: localStorage.getItem("dmgram_token") || "",
    me: null,
    ws: null,
    deferredInstallPrompt: null,
    conversations: [],
    searchQuery: "",
    notes: [],
    storyGroups: [],
    activeChat: null, // { kind: "dm"|"group", id, chatKey, peer?, group? }
    messages: [],
    replyTo: null,
    actionTargetMsg: null,
    viewOnceArmed: false,
    typingTimer: null,
    peerTypingHideTimer: null,
    // Ses kaydi
    mediaRecorder: null,
    voiceChunks: [],
    voiceMime: "audio/webm",
    voiceTimer: null,
    voiceSeconds: 0,
    voiceStream: null,
    voiceCanceled: false,
    activeVoiceAudio: null,
    activeVoiceBtn: null,
    // Profil
    profileReturnTo: "inbox",
    viewingProfile: null,
    // Muzik secici
    musicCallback: null,
    musicMode: "segment", // "segment" | "full"
    musicDraft: null,
    noteSong: null,
    storySong: null,
    storyLyricsStyle: "classic",
    storyLyricsPos: "bottom",
    profileSong: null,
    // Ses & sozler & Jam
    audioMode: "segment", // "segment" | "full" | "jam"
    audioLoopStart: 0,
    audioLoopEnd: 30,
    activeLyrics: [],
    activeLyricsStageEl: null,
    playlistTracks: [],
    activeJam: null,
    jamSeeking: false,
    // Hikaye izleyici
    svGroupIdx: 0,
    svStoryIdx: 0,
    svTimer: null,
    svElapsedMs: 0,
    svDurationMs: 7000,
    svPaused: false,
    svHoldActive: false,
  };

  const $ = (id) => document.getElementById(id);
  const on = (id, ev, fn) => {
    const el = $(id);
    if (el) el.addEventListener(ev, fn);
  };
  const audioEl = $("global-audio");

  // ---------- WEBAPK ----------
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  function updateInstallButtons() {
    const canInstall = Boolean(state.deferredInstallPrompt);
    ["btn-install-app", "btn-install-login", "btn-install-profile"].forEach((id) => {
      const el = $(id);
      if (el) el.classList.toggle("hidden", !canInstall);
    });
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    updateInstallButtons();
  });

  window.addEventListener("appinstalled", () => {
    state.deferredInstallPrompt = null;
    updateInstallButtons();
  });

  async function triggerInstall() {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice.catch(() => {});
    state.deferredInstallPrompt = null;
    updateInstallButtons();
  }
  on("btn-install-app", "click", triggerInstall);
  on("btn-install-login", "click", triggerInstall);
  on("btn-install-profile", "click", triggerInstall);

  // ---------- YARDIMCILAR ----------
  function esc(str) {
    return String(str || "").replace(/[&<>"']/g, (m) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[m]));
  }

  function fmtTime(ts) {
    if (!ts) return "";
    return new Date(ts * 1000).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  }

  function fmtDateDivider(ts) {
    const d = new Date(ts * 1000);
    const today = new Date();
    const yest = new Date();
    yest.setDate(today.getDate() - 1);
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(d, today)) return "Bugun";
    if (sameDay(d, yest)) return "Dun";
    return d.toLocaleDateString("tr-TR", { day: "numeric", month: "short" });
  }

  function fmtCallDur(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    if (s < 60) return `${s} sn`;
    const m = Math.floor(s / 60), rem = s % 60;
    if (m < 60) return (rem === 0 || m >= 10) ? `${m} dk` : `${m} dk ${rem} sn`;
    const h = Math.floor(m / 60), rm = m % 60;
    return rm ? `${h} sa ${rm} dk` : `${h} sa`;
  }

  function fmtSec(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function fmtBytes(b) {
    if (!b) return "0 KB";
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  }

  function isVideoUrl(url) {
    return /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url || "");
  }

  function avatarHTML(user) {
    if (user && user.avatar_url) {
      if (isVideoUrl(user.avatar_url)) {
        return `<video class="avatar-vid" src="${esc(user.avatar_url)}" autoplay loop muted playsinline></video>`;
      }
      return `<img src="${esc(user.avatar_url)}" alt="" />`;
    }
    const ch = ((user && (user.display_name || user.username || user.name)) || "?")[0].toUpperCase();
    return esc(ch);
  }

  function dmKey(u1, u2) {
    const [a, b] = [Number(u1), Number(u2)].sort((x, y) => x - y);
    return `dm:${a}:${b}`;
  }

  function syncMyAvatars() {
    if (!state.me) return;
    const html = avatarHTML(state.me);
    if ($("top-me-avatar")) $("top-me-avatar").innerHTML = html;
    if ($("nav-me-avatar")) $("nav-me-avatar").innerHTML = html;
  }

  function showPanel(name) {
    $("inbox-panel").classList.toggle("hidden", name !== "inbox");
    $("chat-panel").classList.toggle("hidden", name !== "chat");
    $("profile-panel").classList.toggle("hidden", name !== "profile");
    if ($("music-panel")) $("music-panel").classList.toggle("hidden", name !== "music");
    document.querySelector(".bottom-nav")?.classList.toggle("hidden", name === "chat");
    $("nav-profile")?.classList.toggle("active", name === "profile");
    if (name !== "profile" && (state.audioMode !== "jam" && state.audioMode !== "radio") && state.audioMode !== "radio") stopAudio();
    window.DMGram?.onShowPanel?.(name);
  }

  async function api(path, opts = {}) {
    const headers = opts.headers ? { ...opts.headers } : {};
    if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
    if (opts.body && !(opts.body instanceof FormData) && typeof opts.body !== "string") {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.detail || `Sunucu hatasi (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- GLOBAL MODAL / X BUTONLARI (ASLA BOZULMAZ) ----------
  function closeModalEl(modalEl) {
    if (!modalEl) return;
    modalEl.classList.add("hidden");
    if (modalEl.id === "modal-viewers") setStoryPaused(false);
    if (modalEl.id === "modal-avatar-gallery") { $("ag-video")?.pause(); $("ag-video")?.removeAttribute("src"); }
    if (modalEl.id === "modal-post-view") { $("pv-video")?.pause(); $("pv-video")?.removeAttribute("src"); }
    if (modalEl.id === "lightbox") {
      $("lb-video").pause();
      $("lb-video").removeAttribute("src");
    }
    if ((modalEl.id === "modal-note-view" || modalEl.id === "modal-music" || modalEl.id === "modal-post-view") && (state.audioMode !== "jam" && state.audioMode !== "radio")) {
      stopAudio();
    }
    window.DMGram?.onModalClosed?.(modalEl.id);
  }

  function closeAllModals() {
    if ((state.audioMode !== "jam" && state.audioMode !== "radio")) stopAudio();
    document.querySelectorAll(".modal").forEach((m) => m.classList.add("hidden"));
    $("lb-video").pause();
  }

  document.addEventListener("click", (e) => {
    const closeBtn = e.target.closest(".close-modal");
    if (closeBtn) {
      e.preventDefault();
      e.stopPropagation();
      closeModalEl(closeBtn.closest(".modal"));
      return;
    }
    if (e.target.classList && e.target.classList.contains("modal")) {
      closeModalEl(e.target);
    }
  });

  on("lb-close", "click", () => closeModalEl($("lightbox")));

  // ---------- PARCALI KAYIPSIZ YUKLEME ----------
  async function uploadFileChunked(file, onProgress, overrideName, overrideMime) {
    const uploadId = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
    const fname = overrideName || file.name || "dosya";
    const mime = overrideMime || file.type || "application/octet-stream";

    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const fd = new FormData();
      fd.append("upload_id", uploadId);
      fd.append("chunk_index", String(i));
      fd.append("chunk", file.slice(start, end), fname);
      await api("/api/media/chunk", { method: "POST", body: fd });
      if (onProgress) onProgress(Math.round(((i + 1) / totalChunks) * 95));
    }
    const done = await api("/api/media/complete", {
      method: "POST",
      body: { upload_id: uploadId, total_chunks: totalChunks, filename: fname, mime_type: mime },
    });
    if (onProgress) onProgress(100);
    return done;
  }

  // ---------- SES, SOZLER VE CANLI NE DINLIYOR ----------
  function notifyListening(track) {
    if (!state.ws || state.ws.readyState !== 1) return;
    state.ws.send(JSON.stringify({
      type: "listening",
      song: track ? { title: track.title, artist: track.artist } : null,
    }));
  }

  function stopAudio() {
    audioEl.pause();
    audioEl.removeAttribute("src");
    state.activeLyrics = [];
    state.activeLyricsStageEl = null;
    state.audioMode = "segment";
    notifyListening(null);
  }

  function renderLyricsAt(stageEl, lyrics, currentTime) {
    if (!stageEl) return;
    const prevEl = stageEl.querySelector(".lyric-line.prev");
    const currEl = stageEl.querySelector(".lyric-line.curr");
    const nextEl = stageEl.querySelector(".lyric-line.next");
    if (!lyrics || !lyrics.length) {
      if (prevEl) prevEl.textContent = "";
      if (currEl) currEl.textContent = "♪ Sarki caliyor...";
      if (nextEl) nextEl.textContent = "";
      return;
    }
    let idx = -1;
    for (let i = 0; i < lyrics.length; i++) {
      if (lyrics[i].time <= currentTime + 0.15) idx = i;
      else break;
    }
    if (idx === -1) {
      if (prevEl) prevEl.textContent = "";
      if (currEl) currEl.textContent = "♪ ...";
      if (nextEl) nextEl.textContent = lyrics[0]?.text || "";
      return;
    }
    if (prevEl) prevEl.textContent = idx > 0 ? lyrics[idx - 1].text : "";
    if (currEl) currEl.textContent = lyrics[idx].text;
    if (nextEl) nextEl.textContent = idx + 1 < lyrics.length ? lyrics[idx + 1].text : "";
  }

  function playTrackSegment(track, startSec, stageEl, mode = "segment") {
    stopAudio();
    if (!track || !track.audio_url) return;
    state.audioMode = mode;
    window.DMGram?.onAudioModeChanged?.();
    state.audioLoopStart = Math.max(0, Number(startSec || 0));
    state.audioLoopEnd = state.audioLoopStart + SEGMENT_LEN;
    state.activeLyrics = track.lyrics || [];
    state.activeLyricsStageEl = stageEl;
    audioEl.src = track.audio_url;
    audioEl.onloadedmetadata = () => {
      const target = Math.min(state.audioLoopStart, Math.max(0, (audioEl.duration || 0) - 2));
      audioEl.currentTime = target;
      renderLyricsAt(stageEl, state.activeLyrics, target);
      audioEl.play().catch(() => {});
      notifyListening(track);
    };
  }

  audioEl.addEventListener("timeupdate", () => {
    if (state.audioMode === "segment" && audioEl.currentTime >= state.audioLoopEnd) {
      audioEl.currentTime = state.audioLoopStart;
    }
    renderLyricsAt(state.activeLyricsStageEl, state.activeLyrics, audioEl.currentTime);
    if (state.audioMode === "jam" && state.activeJam) {
      renderLyricsAt($("jl-lyrics-stage"), state.activeJam.track?.lyrics || [], audioEl.currentTime);
      if (!state.jamSeeking && isFinite(audioEl.duration)) {
        $("jl-seek").max = String(Math.floor(audioEl.duration));
        $("jl-seek").value = String(Math.floor(audioEl.currentTime));
        $("jl-curr-time").textContent = fmtSec(audioEl.currentTime);
        $("jl-dur-time").textContent = fmtSec(audioEl.duration);
      }
    }
  });

  audioEl.addEventListener("ended", () => {
    if (state.audioMode === "jam" && state.activeJam && state.playlistTracks.length > 1) {
      jamStepTrack(1);
    } else if (state.audioMode === "full") {
      notifyListening(null);
    }
  });

  // ---------- GIRIS & BASLANGIC (YENILEYINCE CIKIS BUGI DUZELTILDI) ----------
  async function boot() {
    if (!state.token) {
      $("login-view").classList.remove("hidden");
      $("app-view").classList.add("hidden");
      return;
    }
    try {
      const { user } = await api("/api/auth/me");
      state.me = user;
      $("login-view").classList.add("hidden");
      $("app-view").classList.remove("hidden");
      $("btn-open-admin").classList.toggle("hidden", user.role !== "admin");
      syncMyAvatars();
      showPanel("inbox");
      connectWS();
      await Promise.allSettled([loadConversations(), loadNotes(), loadStories()]);
    } catch (err) {
      // Sadece gercek 401 yetkisiz hatasinda cikis yap; ag veya gecici hatada oturumu silme!
      if (err && err.status === 401) {
        logout();
      } else {
        console.error("Baslangic baglanti hatasi:", err);
        setTimeout(boot, 2500);
      }
    }
  }

  function logout() {
    stopAudio();
    closeAllModals();
    if (state.ws) { try { state.ws.close(); } catch {} }
    localStorage.removeItem("dmgram_token");
    state.token = "";
    state.me = null;
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
  }

  on("login-form", "submit", async (e) => {
    e.preventDefault();
    $("login-error").textContent = "";
    try {
      const data = await api("/api/auth/login", {
        method: "POST",
        body: {
          username: $("login-username").value.trim(),
          password: $("login-password").value,
        },
      });
      state.token = data.token;
      localStorage.setItem("dmgram_token", data.token);
      await boot();
    } catch (err) {
      $("login-error").textContent = err.message;
    }
  });
  on("pp-logout-btn", "click", logout);

  // ---------- WEBSOCKET ----------
  function showPeerTyping(show, label = "") {
    clearTimeout(state.peerTypingHideTimer);
    $("typing-indicator").classList.toggle("hidden", !show);
    $("typing-name").textContent = show && label ? `${label} yaziyor...` : "";
    if (state.activeChat && state.activeChat.kind === "dm") {
      $("chat-peer-status").textContent = show
        ? "Yaziyor..."
        : (state.activeChat.peer.online ? "Cevrimici" : "Cevrimdisi");
    }
    if (show) {
      $("messages-box").scrollTop = $("messages-box").scrollHeight;
      state.peerTypingHideTimer = setTimeout(() => showPeerTyping(false), 4000);
    }
  }

  function connectWS() {
    if (state.ws) { try { state.ws.close(); } catch {} }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}`);
    state.ws = ws;

    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "new_message") {
        const m = msg.message;
        const isCurrent =
          state.activeChat?.kind === "dm" &&
          ((m.sender_id === state.activeChat.id && m.receiver_id === state.me.id) ||
            (m.sender_id === state.me.id && m.receiver_id === state.activeChat.id));
        if (isCurrent) {
          if (m.sender_id === state.activeChat.id) showPeerTyping(false);
          if (!state.messages.some((x) => x.id === m.id)) {
            state.messages.push(m);
            renderMessages();
          }
          if (m.sender_id === state.activeChat.id) {
            api(`/api/messages/${state.activeChat.id}/read`, { method: "POST" }).catch(() => {});
          }
        }
        loadConversations();
      } else if (msg.type === "message_updated" && state.activeChat?.kind === "dm") {
        const idx = state.messages.findIndex((x) => x.id === msg.message.id);
        if (idx >= 0) { state.messages[idx] = msg.message; renderMessages(); }
        loadConversations();
      } else if (msg.type === "message_deleted" && state.activeChat?.kind === "dm") {
        state.messages = state.messages.filter((x) => x.id !== msg.message_id);
        renderMessages();
        loadConversations();
      } else if (msg.type === "new_group_message") {
        const m = msg.message;
        if (state.activeChat?.kind === "group" && state.activeChat.id === m.group_id) {
          if (m.sender_id !== state.me.id) showPeerTyping(false);
          if (!state.messages.some((x) => x.id === m.id)) {
            state.messages.push(m);
            renderMessages();
          }
        }
        loadConversations();
      } else if (msg.type === "group_message_updated" && state.activeChat?.kind === "group" && state.activeChat.id === msg.group_id) {
        const idx = state.messages.findIndex((x) => x.id === msg.message.id);
        if (idx >= 0) { state.messages[idx] = msg.message; renderMessages(); }
        loadConversations();
      } else if (msg.type === "group_message_deleted" && state.activeChat?.kind === "group" && state.activeChat.id === msg.group_id) {
        state.messages = state.messages.filter((x) => x.id !== msg.message_id);
        renderMessages();
        loadConversations();
      } else if (msg.type === "read_receipt") {
        if (state.activeChat?.kind === "dm" && msg.by_user_id === state.activeChat.id) {
          state.messages.forEach((m) => { if (m.sender_id === state.me.id) m.is_read = true; });
          renderMessages();
        }
      } else if (msg.type === "message_reaction" && state.activeChat?.kind === "dm") {
        const found = state.messages.find((m) => m.id === msg.message_id);
        if (found) { found.reactions = msg.reactions; renderMessages(); }
      } else if (msg.type === "group_message_reaction" && state.activeChat?.kind === "group" && state.activeChat.id === msg.group_id) {
        const found = state.messages.find((m) => m.id === msg.message_id);
        if (found) { found.reactions = msg.reactions; renderMessages(); }
      } else if (msg.type === "typing") {
        if (state.activeChat?.kind === "dm" && msg.from_user_id === state.activeChat.id) showPeerTyping(Boolean(msg.is_typing));
      } else if (msg.type === "group_typing") {
        if (state.activeChat?.kind === "group" && msg.group_id === state.activeChat.id) showPeerTyping(Boolean(msg.is_typing), msg.from_name || "");
      } else if (msg.type === "theme_updated") {
        // Global vurgu rengi Ayarlar sekmesinden yonetilir
      } else if (msg.type === "playlist_updated") {
        if (state.activeChat && state.activeChat.chatKey === msg.chat_key) loadChatPlaylist();
      } else if (msg.type === "jam_state") {
        if (state.activeChat && state.activeChat.chatKey === msg.chat_key) applyJamState(msg.jam);
      } else if (msg.type === "listening_update") {
        state.conversations.forEach((c) => {
          if (c.kind === "dm" && c.peer.id === msg.user_id) c.peer.listening = msg.song;
        });
        renderConversations();
      } else if (msg.type === "group_updated") {
        loadConversations();
      } else if (msg.type === "presence") {
        loadConversations();
        if (state.activeChat?.kind === "dm" && state.activeChat.id === msg.user_id) {
          state.activeChat.peer.online = msg.online;
          $("chat-peer-dot").classList.toggle("hidden", !msg.online);
          $("chat-peer-status").textContent = msg.online ? "Cevrimici" : "Cevrimdisi";
        }
      } else if (msg.type === "note_updated") {
        loadNotes();
      } else if (msg.type === "story_updated") {
        loadStories();
      } else if (msg.type === "sticker_updated") {
        window.DMGram?.onStickerUpdated?.();
      } else if (msg.type && msg.type.startsWith("call_")) {
        window.DMGram?.onCallSignal?.(msg);
      }
    };

    ws.onopen = () => {
      clearInterval(state._wsPing);
      state._wsPing = setInterval(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
      }, 25000);
    };

    ws.onclose = () => {
      clearInterval(state._wsPing);
      if (state.token) setTimeout(connectWS, 3000);
    };
  }

  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || !state.token) return;
    if (!state.ws || state.ws.readyState > 1) connectWS();
    if (state.activeChat) {
      try {
        const ep = state.activeChat.kind === "group"
          ? `/api/groups/${state.activeChat.id}/messages`
          : `/api/messages/${state.activeChat.id}`;
        const { messages } = await api(ep);
        state.messages = messages;
        renderMessages();
      } catch {}
    }
  });

  // ---------- BIRLIKTE DINLE (JAM) & CALMA LISTESI ----------
  function applyChatAccent(color) {
    document.documentElement.style.setProperty("--chat-accent", color || "#3797F0");
  }

  async function loadChatPlaylist() {
    if (!state.activeChat) return;
    try {
      const { tracks } = await api(`/api/chats/${encodeURIComponent(state.activeChat.chatKey)}/playlist`);
      state.playlistTracks = tracks;
      renderPlaylistItems();
    } catch {}
  }

  function renderPlaylistItems() {
    const box = $("playlist-items");
    if (!state.playlistTracks.length) {
      box.innerHTML = `<div class="muted center xs">Bu sohbette henuz sarki yok. Yukaridan ekle veya sohbete sarki gonder.</div>`;
      return;
    }
    box.innerHTML = state.playlistTracks.map((t, idx) => `
      <div class="list-row">
        <div class="row gap flex1 truncate">
          <img class="track-cover" src="${esc(t.thumbnail)}" alt="" />
          <div class="track-meta">
            <div class="bold truncate">${esc(t.title)}</div>
            <div class="muted xs truncate">${esc(t.artist)} • ${esc(t.added_by_name || "")}</div>
          </div>
        </div>
        <div class="row gap-sm">
          <button class="btn-primary sm pl-jam-btn" data-idx="${idx}" type="button">Jam</button>
          <button class="icon-btn tiny pl-del-btn" data-vid="${esc(t.video_id)}" type="button">✕</button>
        </div>
      </div>
    `).join("");

    box.querySelectorAll(".pl-jam-btn").forEach((b) => {
      b.onclick = () => {
        const t = state.playlistTracks[Number(b.dataset.idx)];
        if (t) {
          closeModalEl($("modal-playlist"));
          startJamWithTrack(t, 0, true);
        }
      };
    });
    box.querySelectorAll(".pl-del-btn").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/chats/${encodeURIComponent(state.activeChat.chatKey)}/playlist/${encodeURIComponent(b.dataset.vid)}`, { method: "DELETE" });
        loadChatPlaylist();
      };
    });
  }

  function startJamWithTrack(track, position = 0, isPlaying = true) {
    if (!state.activeChat || !state.ws || state.ws.readyState !== 1) return;
    state.ws.send(JSON.stringify({
      type: "jam_update",
      chat_key: state.activeChat.chatKey,
      video_id: track.video_id,
      is_playing: isPlaying,
      position,
    }));
  }

  function applyJamState(jam) {
    state.activeJam = jam;
    if (!jam || !jam.track) {
      $("jam-bar").classList.add("hidden");
      closeModalEl($("modal-jam-lyrics"));
      if (state.audioMode === "jam") stopAudio();
      return;
    }
    const t = jam.track;
    $("jam-bar").classList.remove("hidden");
    $("jam-cover").src = t.thumbnail || "";
    $("jam-title").textContent = t.title;
    $("jam-sub").textContent = `${t.artist} • Birlikte Dinle`;
    $("jam-play-btn").textContent = jam.is_playing ? "⏸" : "▶";

    // Jam modalini guncelle
    $("jl-bg").style.backgroundImage = t.thumbnail ? `url("${t.thumbnail}")` : "";
    $("jl-cover").src = t.thumbnail || "";
    $("jl-title").textContent = t.title;
    $("jl-artist").textContent = t.artist;
    $("jl-play").textContent = jam.is_playing ? "⏸" : "▶";

    const sameTrack = state.audioMode === "jam" && audioEl.src && audioEl.src.includes(t.video_id);
    state.audioMode = "jam";
    window.DMGram?.onAudioModeChanged?.();
    state.activeLyrics = t.lyrics || [];
    state.activeLyricsStageEl = $("jl-lyrics-stage");

    if (!sameTrack) {
      audioEl.src = t.audio_url;
      audioEl.onloadedmetadata = () => {
        audioEl.currentTime = Math.min(jam.position || 0, Math.max(0, (audioEl.duration || 0) - 1));
        if (jam.is_playing) audioEl.play().catch(() => {});
        else audioEl.pause();
        renderLyricsAt($("jl-lyrics-stage"), t.lyrics || [], audioEl.currentTime);
      };
    } else {
      if (Math.abs((audioEl.currentTime || 0) - (jam.position || 0)) > 1.8) {
        audioEl.currentTime = jam.position || 0;
      }
      if (jam.is_playing && audioEl.paused) audioEl.play().catch(() => {});
      if (!jam.is_playing && !audioEl.paused) audioEl.pause();
    }
    notifyListening(jam.is_playing ? t : null);
  }

  function jamStepTrack(dir) {
    if (!state.activeJam || !state.playlistTracks.length) return;
    const idx = state.playlistTracks.findIndex((t) => t.video_id === state.activeJam.video_id);
    const nextIdx = (idx + dir + state.playlistTracks.length) % state.playlistTracks.length;
    startJamWithTrack(state.playlistTracks[nextIdx], 0, true);
  }

  on("btn-chat-playlist", "click", async () => {
    await loadChatPlaylist();
    $("modal-playlist").classList.remove("hidden");
  });

  on("btn-pl-add-song", "click", () => {
    closeModalEl($("modal-playlist"));
    openMusicPicker(async (track) => {
      if (!state.activeChat) return;
      await api(`/api/chats/${encodeURIComponent(state.activeChat.chatKey)}/playlist`, {
        method: "POST",
        body: { video_id: track.video_id },
      });
      await loadChatPlaylist();
      startJamWithTrack(track, 0, true);
    }, "full", "Listeye Ekle & Jam Baslat");
  });

  on("jam-open-lyrics", "click", () => {
    if (state.activeJam) $("modal-jam-lyrics").classList.remove("hidden");
  });

  const toggleJamPlay = () => {
    if (!state.activeJam) return;
    startJamWithTrack(state.activeJam.track, audioEl.currentTime || 0, !state.activeJam.is_playing);
  };
  on("jam-play-btn", "click", toggleJamPlay);
  on("jl-play", "click", toggleJamPlay);
  on("jl-prev", "click", () => jamStepTrack(-1));
  on("jl-next", "click", () => jamStepTrack(1));

  on("jl-seek", "input", () => { state.jamSeeking = true; $("jl-curr-time").textContent = fmtSec($("jl-seek").value); });
  on("jl-seek", "change", () => {
    state.jamSeeking = false;
    if (state.activeJam) startJamWithTrack(state.activeJam.track, Number($("jl-seek").value || 0), state.activeJam.is_playing);
  });

  on("jam-leave-btn", "click", () => {
    if (state.activeChat && state.ws && state.ws.readyState === 1) {
      state.ws.send(JSON.stringify({ type: "jam_stop", chat_key: state.activeChat.chatKey }));
    }
  });

  // ---------- SOHBET TEMA RENGI ----------
  on("btn-chat-theme", "click", () => $("modal-chat-theme").classList.remove("hidden"));
  if ($("theme-swatches")) {
    $("theme-swatches").querySelectorAll(".theme-opt").forEach((b) => {
      b.addEventListener("click", async () => {
        if (!state.activeChat) return;
        const color = b.dataset.color;
        applyChatAccent(color);
        await api(`/api/chats/${encodeURIComponent(state.activeChat.chatKey)}/theme`, {
          method: "PUT",
          body: { color },
        }).catch(() => {});
        closeModalEl($("modal-chat-theme"));
      });
    });
  }

  // ---------- ARAMA, ALT NAV, YENI MESAJ / GRUP ----------
  on("btn-toggle-search", "click", () => {
    const wrap = $("inbox-search-wrap");
    const show = wrap.classList.contains("hidden");
    wrap.classList.toggle("hidden", !show);
    if (show) $("inbox-search-input").focus();
    else {
      state.searchQuery = "";
      $("inbox-search-input").value = "";
      $("btn-clear-search").classList.add("hidden");
      renderConversations();
    }
  });

  on("inbox-search-input", "input", (e) => {
    state.searchQuery = e.target.value.trim().toLowerCase();
    $("btn-clear-search").classList.toggle("hidden", !state.searchQuery);
    renderConversations();
  });

  on("btn-clear-search", "click", () => {
    state.searchQuery = "";
    $("inbox-search-input").value = "";
    $("btn-clear-search").classList.add("hidden");
    renderConversations();
  });

  on("nav-inbox", "click", () => {
    showPanel("inbox");
    document.querySelector(".inbox-scroll")?.scrollTo({ top: 0, behavior: "smooth" });
  });
  on("nav-story", "click", openStoryCreator);
  on("nav-note", "click", () => {
    const myNote = state.notes.find((n) => n.user_id === state.me?.id);
    if (myNote) openNoteView(myNote);
    else openNoteEditor(null);
  });
  on("nav-profile", "click", () => openProfilePage(state.me.id, "inbox"));
  on("btn-open-profile", "click", () => openProfilePage(state.me.id, "inbox"));

  let cachedAllUsers = [];
  on("btn-new-chat", "click", async () => {
    closeAllModals();
    $("tab-new-dm").classList.add("active");
    $("tab-new-group").classList.remove("active");
    $("pane-new-dm").classList.remove("hidden");
    $("pane-new-group").classList.add("hidden");
    $("new-chat-search").value = "";
    $("new-group-name").value = "";
    $("modal-new-chat").classList.remove("hidden");
    const { users } = await api("/api/users");
    cachedAllUsers = users.filter((u) => u.id !== state.me.id);
    renderNewChatList("");
    renderNewGroupMembers();
  });

  on("tab-new-dm", "click", () => {
    $("tab-new-dm").classList.add("active");
    $("tab-new-group").classList.remove("active");
    $("pane-new-dm").classList.remove("hidden");
    $("pane-new-group").classList.add("hidden");
  });
  on("tab-new-group", "click", () => {
    $("tab-new-group").classList.add("active");
    $("tab-new-dm").classList.remove("active");
    $("pane-new-group").classList.remove("hidden");
    $("pane-new-dm").classList.add("hidden");
  });
  on("new-chat-search", "input", (e) => renderNewChatList(e.target.value.trim().toLowerCase()));

  function renderNewChatList(q) {
    const list = cachedAllUsers.filter((u) => !q || u.display_name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q));
    const box = $("new-chat-list");
    if (!list.length) { box.innerHTML = `<div class="muted center xs mt-sm">Kullanici bulunamadi.</div>`; return; }
    box.innerHTML = list.map((u) => `
      <div class="list-row clickable" data-uid="${u.id}">
        <div class="row gap">
          <div class="avatar-wrap"><div class="avatar sm">${avatarHTML(u)}</div>${u.online ? '<span class="online-dot sm"></span>' : ""}</div>
          <div><div class="bold row gap-sm"><span>${esc(u.display_name)}</span>${u.is_bot ? '<span class="bot-tag">BOT</span>' : ""}</div><div class="muted xs">@${esc(u.username)}</div></div>
        </div>
        <span class="accent-txt xs bold">Mesaj</span>
      </div>`).join("");
    box.querySelectorAll("[data-uid]").forEach((el) => {
      el.addEventListener("click", () => {
        const u = cachedAllUsers.find((x) => x.id === Number(el.dataset.uid));
        if (u) { closeAllModals(); openDMChat(u); }
      });
    });
  }

  function renderNewGroupMembers() {
    const box = $("new-group-members");
    if (!cachedAllUsers.length) { box.innerHTML = `<div class="muted center xs">Eklenecek baska kullanici yok.</div>`; return; }
    box.innerHTML = cachedAllUsers.map((u) => `
      <label class="list-row clickable">
        <div class="row gap"><div class="avatar sm">${avatarHTML(u)}</div><div><div class="bold row gap-sm"><span>${esc(u.display_name)}</span>${u.is_bot ? '<span class="bot-tag">BOT</span>' : ""}</div><div class="muted xs">@${esc(u.username)}</div></div></div>
        <input type="checkbox" class="grp-mem-chk" value="${u.id}" />
      </label>`).join("");
  }

  on("btn-create-group-submit", "click", async () => {
    const name = $("new-group-name").value.trim();
    const memberIds = [...document.querySelectorAll(".grp-mem-chk:checked")].map((c) => Number(c.value));
    if (name.length < 2) return alert("Grup adi en az 2 karakter olmali.");
    if (!memberIds.length) return alert("En az 1 uye secmelisin.");
    try {
      const { group } = await api("/api/groups", { method: "POST", body: { name, member_ids: memberIds } });
      closeAllModals();
      await loadConversations();
      openGroupChat(group);
    } catch (e) { alert(e.message); }
  });

  // ---------- SOHBET LISTESI ----------
  async function loadConversations() {
    const { conversations } = await api("/api/conversations");
    state.conversations = conversations;
    renderConversations();
  }

  function renderConversations() {
    const box = $("conversations-list");
    const q = state.searchQuery;
    const filtered = state.conversations.filter((c) => {
      if (!q) return true;
      const title = c.kind === "group" ? c.group.name : `${c.peer.display_name} ${c.peer.username}`;
      return title.toLowerCase().includes(q) || (c.last_message || "").toLowerCase().includes(q);
    });
    if (!filtered.length) {
      box.innerHTML = `<div class="muted center xs mt">${q ? "Eslesen sohbet yok." : "Henuz aktif sohbet yok. Ustteki kalem simgesinden baslat."}</div>`;
      return;
    }
    box.innerHTML = filtered.map((c, idx) => {
      if (c.kind === "group") {
        return `
          <div class="conv-item" data-conv-idx="${idx}">
            <div class="avatar group-av">${avatarHTML(c.group)}</div>
            <div class="conv-body">
              <div class="conv-top">
                <span class="conv-name"><span class="truncate">${esc(c.group.name)}</span><span class="grp-tag">Grup</span></span>
                <span class="conv-time">${fmtTime(c.last_time)}</span>
              </div>
              <div class="conv-sub"><span class="conv-preview">${esc(c.last_message)}</span></div>
            </div>
          </div>`;
      }
      const listening = c.peer.listening
        ? `<div class="now-listening-chip"><span class="eq-bars"><i></i><i></i><i></i></span><span class="truncate">${esc(c.peer.listening.title)}</span></div>`
        : "";
      return `
        <div class="conv-item" data-conv-idx="${idx}">
          <div class="avatar-wrap">
            <div class="avatar">${avatarHTML(c.peer)}</div>
            ${c.peer.online ? '<span class="online-dot"></span>' : ""}
          </div>
          <div class="conv-body">
            <div class="conv-top">
              <span class="conv-name"><span class="truncate">${esc(c.peer.display_name)}</span>${c.peer.is_bot ? '<span class="bot-tag">BOT</span>' : ""}</span>
              <span class="conv-time">${fmtTime(c.last_time)}</span>
            </div>
            <div class="conv-sub">
              <span class="conv-preview ${c.unread ? "unread" : ""}">${esc(c.last_message)}</span>
              ${c.unread ? `<span class="unread-badge">${c.unread}</span>` : ""}
            </div>
            ${listening}
          </div>
        </div>`;
    }).join("");

    box.querySelectorAll(".conv-item").forEach((el) => {
      el.addEventListener("click", () => {
        const item = filtered[Number(el.dataset.convIdx)];
        if (!item) return;
        if (item.kind === "group") openGroupChat(item.group);
        else openDMChat(item.peer);
      });
    });
  }

  // ---------- TAM EKRAN PROFIL SAYFASI ----------
  async function openProfilePage(userId, returnTo = "inbox") {
    closeAllModals();
    state.profileReturnTo = returnTo;
    const [{ user }, { posts }] = await Promise.all([api(`/api/users/${userId}`), api(`/api/users/${userId}/posts`)]);
    state.viewingPosts = posts || [];
    state.viewingProfile = user;
    const isMe = user.id === state.me.id;

    $("pp-top-username").textContent = "@" + user.username;
    $("pp-logout-btn").classList.add("hidden");
    $("btn-profile-sidebar")?.classList.toggle("hidden", !isMe);
    $("pp-avatar").innerHTML = avatarHTML(user);
    $("pp-avatar-ring").classList.toggle("has-story", Boolean(user.has_active_story));
    $("pp-avatar-upload-wrap").classList.toggle("hidden", !isMe);
    $("pp-avatar-video-wrap")?.classList.toggle("hidden", !isMe);
    $("pp-display-name").textContent = user.display_name;
    $("pp-handle").textContent = "@" + user.username + (user.online ? " • Cevrimici" : "");
    $("pp-bio").textContent = user.bio || (isMe ? "Biyografi eklemek icin profili duzenle" : "Biyografi yok");
    $("pp-stat-groups").textContent = String(user.group_count || 0);
    $("pp-stat-media").textContent = String(state.viewingPosts.length);

    $("pp-actions-me").classList.toggle("hidden", !isMe);
    $("pp-actions-other").classList.toggle("hidden", isMe);
    $("btn-install-profile").classList.toggle("hidden", !isMe || !state.deferredInstallPrompt);

    $("pp-avatar-ring").onclick = () => {
      if (!user.has_active_story) return;
      const gIdx = state.storyGroups.findIndex((g) => g.user_id === user.id);
      if (gIdx >= 0) openStoryViewer(gIdx);
    };

    if (!isMe) {
      $("btn-pp-dm").onclick = () => openDMChat(user);
      const cfBtn = $("btn-pp-toggle-cf");
      cfBtn.textContent = user.is_close_friend ? "★ Yakinlarda" : "☆ Yakin Ekle";
      cfBtn.style.color = user.is_close_friend ? "var(--online)" : "";
      cfBtn.onclick = async () => {
        const res = await api("/api/close-friends/toggle", { method: "POST", body: { friend_id: user.id } });
        user.is_close_friend = res.added;
        cfBtn.textContent = res.added ? "★ Yakinlarda" : "☆ Yakin Ekle";
        cfBtn.style.color = res.added ? "var(--online)" : "";
      };
    }

    const sc = $("pp-song-card");
    if (user.pinned_song) {
      sc.classList.remove("hidden");
      sc.classList.add("rel-card");
      sc.innerHTML = `
        <div class="blur-bg" style="background-image:url('${esc(user.pinned_song.thumbnail)}')"></div>
        <div class="rel-inner">
          <div class="music-card-head">
            <img class="track-cover lg" src="${esc(user.pinned_song.thumbnail)}" alt="" />
            <div class="track-meta">
              <div class="bold truncate">${esc(user.pinned_song.title)}</div>
              <div class="muted xs truncate">${esc(user.pinned_song.artist)}</div>
            </div>
            <button id="pp-song-play" class="play-pill" type="button">▶</button>
          </div>
          <div id="pp-lyrics-stage" class="lyrics-stage compact">
            <div class="lyric-line prev"></div><div class="lyric-line curr"></div><div class="lyric-line next"></div>
          </div>
        </div>`;
      $("pp-song-play").onclick = () => {
        if (audioEl.paused || !audioEl.src.includes(user.pinned_song.video_id)) {
          playTrackSegment(user.pinned_song, user.pinned_song_start || 0, $("pp-lyrics-stage"), "segment");
          $("pp-song-play").textContent = "⏸";
        } else {
          audioEl.pause();
          $("pp-song-play").textContent = "▶";
        }
      };
    } else {
      sc.classList.add("hidden");
    }

    $("pp-media-title").textContent = "Gonderiler";
    $("btn-pp-new-post")?.classList.toggle("hidden", !isMe);
    const grid = $("pp-media-grid");
    grid.innerHTML = !state.viewingPosts.length
      ? `<div class="muted xs center" style="grid-column:1/-1;padding:22px 0;">${isMe ? "Henuz gonderi paylasmadin." : "Henuz gonderi yok."}</div>`
      : state.viewingPosts.map((p, idx) => `
          <div class="media-tile" data-post-idx="${idx}">
            ${p.media.media_type === "video"
              ? `<video src="${esc(p.media.original_url)}" muted preload="metadata"></video><span class="media-tile-vid">▶</span>`
              : `<img src="${esc(p.media.thumb_url)}" loading="lazy" alt="" />`}
          </div>`).join("");
    grid.querySelectorAll("[data-post-idx]").forEach((el) => {
      el.addEventListener("click", () => {
        const post = state.viewingPosts[Number(el.dataset.postIdx)];
        if (post) window.DMGram?.openPostViewer?.(post);
      });
    });
    showPanel("profile");
    window.DMGram?.onProfileOpened?.(user);
  }

  on("btn-back-profile", "click", () => showPanel(state.profileReturnTo === "chat" && state.activeChat ? "chat" : "inbox"));
  async function handleAvatarUpload(e) {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const st = $("pp-avatar-status");
    if (st) st.textContent = (f.type || "").startsWith("video/") ? "Profil videosu yukleniyor..." : "Profil fotografi yukleniyor...";
    const fd = new FormData();
    fd.append("file", f);
    try {
      const { user } = await api("/api/profile/avatar", { method: "POST", body: fd });
      state.me = user;
      syncMyAvatars();
      $("pp-avatar").innerHTML = avatarHTML(user);
      window.DMGram?.onProfileOpened?.(user);
      loadNotes();
      if (st) st.textContent = "";
    } catch (err) {
      if (st) st.textContent = "";
      alert("Profil medyasi yuklenemedi: " + err.message);
    }
  }
  on("pp-avatar-input", "change", handleAvatarUpload);
  on("pp-avatar-video-input", "change", handleAvatarUpload);

  on("btn-pp-edit", "click", () => {
    $("prof-edit-name").value = state.me.display_name;
    $("prof-edit-bio").value = state.me.bio || "";
    state.profileSong = state.me.pinned_song ? { track: state.me.pinned_song, start: state.me.pinned_song_start || 0 } : null;
    renderProfileSongDraft();
    $("modal-profile-edit").classList.remove("hidden");
  });

  function renderProfileSongDraft() {
    const box = $("prof-selected-song");
    if (state.profileSong) {
      box.textContent = `♪ ${state.profileSong.track.title} — ${state.profileSong.track.artist}`;
      box.classList.remove("hidden");
      $("btn-prof-clear-song").classList.remove("hidden");
    } else {
      box.classList.add("hidden");
      $("btn-prof-clear-song").classList.add("hidden");
    }
  }
  on("btn-prof-pick-song", "click", () => openMusicPicker((t, s) => { state.profileSong = { track: t, start: s }; renderProfileSongDraft(); }, "segment", "Profil Sarkisi Sec"));
  on("btn-prof-clear-song", "click", () => { state.profileSong = null; renderProfileSongDraft(); });
  on("btn-prof-save", "click", async () => {
    const { user } = await api("/api/profile", {
      method: "PUT",
      body: {
        display_name: $("prof-edit-name").value.trim(),
        bio: $("prof-edit-bio").value.trim(),
        pinned_song_id: state.profileSong ? state.profileSong.track.video_id : null,
        pinned_song_start: state.profileSong ? state.profileSong.start : 0,
      },
    });
    state.me = user;
    closeAllModals();
    openProfilePage(state.me.id, state.profileReturnTo);
  });

  on("btn-pp-cf", "click", async () => {
    const [{ users }, { friend_ids }] = await Promise.all([api("/api/users"), api("/api/close-friends")]);
    const set = new Set(friend_ids);
    const others = users.filter((u) => u.id !== state.me.id);
    const box = $("cf-users-list");
    box.innerHTML = others.length
      ? others.map((u) => `<label class="list-row clickable"><div class="row gap"><div class="avatar sm">${avatarHTML(u)}</div><span>${esc(u.display_name)}</span></div><input type="checkbox" class="cf-chk" data-uid="${u.id}" ${set.has(u.id) ? "checked" : ""} /></label>`).join("")
      : `<div class="muted center xs">Baska kullanici yok.</div>`;
    box.querySelectorAll(".cf-chk").forEach((c) => {
      c.addEventListener("change", () => api("/api/close-friends/toggle", { method: "POST", body: { friend_id: Number(c.dataset.uid) } }));
    });
    $("modal-close-friends").classList.remove("hidden");
  });

  // ---------- NOTLAR ----------
  async function loadNotes() {
    const { notes } = await api("/api/notes");
    state.notes = notes;
    const strip = $("notes-strip");
    const myNote = notes.find((n) => n.user_id === state.me.id);

    let html = `
      <div class="note-item" id="my-note-bubble">
        <div class="note-bubble ${myNote?.song ? "has-song" : ""}">
          ${myNote?.song ? `<div class="note-song-row">♪ <span>${esc(myNote.song.title)}</span></div>` : ""}
          ${esc(myNote ? (myNote.text || (myNote.song ? "" : "Notun...")) : "Not birak...")}
        </div>
        <div class="avatar">${avatarHTML(state.me)}</div>
        ${myNote?.song ? '<span class="note-music-dot">♪</span>' : ""}
        <div class="note-name truncate">Notun</div>
      </div>`;
    for (const n of notes) {
      if (n.user_id === state.me.id) continue;
      html += `
        <div class="note-item" data-note-uid="${n.user_id}">
          <div class="note-bubble ${n.song ? "has-song" : ""}">
            ${n.song ? `<div class="note-song-row">♪ <span>${esc(n.song.title)}</span></div>` : ""}
            ${esc(n.text || "")}
          </div>
          <div class="avatar">${avatarHTML(n)}</div>
          ${n.song ? '<span class="note-music-dot">♪</span>' : ""}
          <div class="note-name truncate">${esc(n.display_name)}</div>
        </div>`;
    }
    strip.innerHTML = html;

    on("my-note-bubble", "click", () => (myNote ? openNoteView(myNote) : openNoteEditor(null)));
    strip.querySelectorAll("[data-note-uid]").forEach((el) => {
      el.addEventListener("click", () => {
        const note = state.notes.find((x) => x.user_id === Number(el.dataset.noteUid));
        if (note) openNoteView(note);
      });
    });
  }

  function openNoteEditor(existingNote) {
    closeAllModals();
    $("note-text-input").value = existingNote?.text || "";
    state.noteSong = existingNote?.song ? { track: existingNote.song, start: existingNote.song_start || 0 } : null;
    renderNoteSongPreview();
    $("btn-note-delete").classList.toggle("hidden", !existingNote);
    $("modal-note-edit").classList.remove("hidden");
  }

  function renderNoteSongPreview() {
    const box = $("note-selected-song");
    if (state.noteSong) {
      box.textContent = `♪ ${state.noteSong.track.title} — ${state.noteSong.track.artist} (${fmtSec(state.noteSong.start)})`;
      box.classList.remove("hidden");
      $("btn-note-clear-song").classList.remove("hidden");
    } else {
      box.classList.add("hidden");
      $("btn-note-clear-song").classList.add("hidden");
    }
  }
  on("btn-note-pick-song", "click", () => openMusicPicker((t, s) => { state.noteSong = { track: t, start: s }; renderNoteSongPreview(); }, "segment", "Not Sarkisi Sec"));
  on("btn-note-clear-song", "click", () => { state.noteSong = null; renderNoteSongPreview(); });
  on("btn-note-save", "click", async () => {
    try {
      await api("/api/notes", { method: "POST", body: { text: $("note-text-input").value.trim(), song_id: state.noteSong ? state.noteSong.track.video_id : null, song_start: state.noteSong ? state.noteSong.start : 0 } });
      closeAllModals();
      loadNotes();
    } catch (e) { alert(e.message); }
  });
  on("btn-note-delete", "click", async () => { await api("/api/notes", { method: "DELETE" }); closeAllModals(); loadNotes(); });

  function openNoteView(note) {
    closeAllModals();
    $("nv-avatar").innerHTML = avatarHTML(note);
    $("nv-name").textContent = note.display_name;
    $("nv-time").textContent = fmtTime(note.created_at);
    $("nv-text").textContent = note.text || "";
    $("nv-text").classList.toggle("hidden", !note.text);

    const isOwner = note.user_id === state.me.id;
    $("nv-reply-wrap").classList.toggle("hidden", isOwner);
    $("nv-owner-actions").classList.toggle("hidden", !isOwner);
    $("nv-reply-input").value = "";

    $("nv-edit-btn").onclick = () => openNoteEditor(note);
    $("nv-del-btn").onclick = async () => { await api("/api/notes", { method: "DELETE" }); closeAllModals(); loadNotes(); };
    $("nv-reply-send").onclick = async () => {
      const txt = $("nv-reply-input").value.trim();
      if (!txt) return;
      await api(`/api/messages/${note.user_id}`, {
        method: "POST",
        body: { text: txt, context_type: "note", context_text: note.text || (note.song ? `♪ ${note.song.title}` : "Notuna yanit verdi") },
      });
      closeAllModals();
      await loadConversations();
      const found = state.conversations.find((c) => c.kind === "dm" && c.peer.id === note.user_id);
      if (found) openDMChat(found.peer);
    };

    if (note.song) {
      $("nv-music-box").classList.remove("hidden");
      $("nv-music-bg").style.backgroundImage = note.song.thumbnail ? `url("${note.song.thumbnail}")` : "";
      $("nv-cover").src = note.song.thumbnail || "";
      $("nv-song-title").textContent = note.song.title;
      $("nv-song-artist").textContent = note.song.artist;
      $("nv-play-toggle").textContent = "⏸";
      $("nv-play-toggle").onclick = () => {
        if (audioEl.paused) { audioEl.play(); $("nv-play-toggle").textContent = "⏸"; }
        else { audioEl.pause(); $("nv-play-toggle").textContent = "▶"; }
      };
      playTrackSegment(note.song, note.song_start || 0, $("nv-lyrics-stage"), "segment");
    } else {
      $("nv-music-box").classList.add("hidden");
    }
    $("modal-note-view").classList.remove("hidden");
  }

  // ---------- HIKAYELER ----------
  async function loadStories() {
    const { groups } = await api("/api/stories");
    state.storyGroups = groups;
    const strip = $("stories-strip");
    let html = `<div class="story-item" id="story-add-quick"><div class="story-ring add"><div class="avatar">＋</div></div><div class="story-name truncate">Ekle</div></div>`;
    groups.forEach((g, idx) => {
      const ringCls = !g.has_unseen ? "seen" : (g.has_close_friends ? "cf" : "");
      html += `<div class="story-item" data-group-idx="${idx}"><div class="story-ring ${ringCls}"><div class="avatar">${avatarHTML(g)}</div></div><div class="story-name truncate">${g.user_id === state.me.id ? "Hikayen" : esc(g.display_name)}</div></div>`;
    });
    strip.innerHTML = html;
    on("story-add-quick", "click", openStoryCreator);
    strip.querySelectorAll("[data-group-idx]").forEach((el) => el.addEventListener("click", () => openStoryViewer(Number(el.dataset.groupIdx))));
  }

  function openStoryCreator() {
    closeAllModals();
    $("story-file-input").value = "";
    $("story-file-label").textContent = "Fotograf veya Video Sec (Orijinal Kalite)";
    $("story-overlay-input").value = "";
    $("story-caption-input").value = "";
    $("story-poll-q").value = "";
    $("story-poll-a").value = "";
    $("story-poll-b").value = "";
    $("story-poll-box").classList.add("hidden");
    $("story-cf-check").checked = false;
    $("story-upload-status").textContent = "";
    state.storySong = null;
    state.storyLyricsStyle = "classic";
    state.storyLyricsPos = "bottom";
    $("story-selected-song").classList.add("hidden");
    $("btn-story-clear-song").classList.add("hidden");
    $("story-lyrics-options").classList.add("hidden");
    $("story-style-pills").querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset.style === "classic"));
    $("story-pos-pills").querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset.pos === "bottom"));
    $("modal-story-create").classList.remove("hidden");
  }

  on("story-file-input", "change", (e) => {
    const f = e.target.files[0];
    if (f) $("story-file-label").textContent = `${f.name} (${fmtBytes(f.size)})`;
  });
  on("btn-toggle-poll", "click", () => $("story-poll-box").classList.toggle("hidden"));
  $("story-style-pills")?.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => {
      state.storyLyricsStyle = c.dataset.style;
      $("story-style-pills").querySelectorAll(".chip").forEach((x) => x.classList.toggle("active", x === c));
    });
  });
  $("story-pos-pills")?.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => {
      state.storyLyricsPos = c.dataset.pos;
      $("story-pos-pills").querySelectorAll(".chip").forEach((x) => x.classList.toggle("active", x === c));
    });
  });
  on("btn-story-pick-song", "click", () => {
    openMusicPicker((track, start) => {
      state.storySong = { track, start };
      $("story-selected-song").textContent = `♪ ${track.title} — ${track.artist} (${fmtSec(start)})`;
      $("story-selected-song").classList.remove("hidden");
      $("btn-story-clear-song").classList.remove("hidden");
      $("story-lyrics-options").classList.remove("hidden");
    }, "segment", "Hikaye Sarkisi Sec");
  });
  on("btn-story-clear-song", "click", () => {
    state.storySong = null;
    $("story-selected-song").classList.add("hidden");
    $("btn-story-clear-song").classList.add("hidden");
    $("story-lyrics-options").classList.add("hidden");
  });
  on("btn-story-submit", "click", async () => {
    const file = $("story-file-input").files[0];
    if (!file) return alert("Once fotograf veya video sec.");
    const btn = $("btn-story-submit");
    btn.disabled = true;
    try {
      const uploaded = await uploadFileChunked(file, (pct) => { $("story-upload-status").textContent = `Yukleniyor... %${pct}`; });
      await api("/api/stories", {
        method: "POST",
        body: {
          media_id: uploaded.media_id,
          overlay_text: $("story-overlay-input").value.trim(),
          caption: $("story-caption-input").value.trim(),
          song_id: state.storySong ? state.storySong.track.video_id : null,
          song_start: state.storySong ? state.storySong.start : 0,
          lyrics_style: state.storyLyricsStyle,
          lyrics_pos: state.storyLyricsPos,
          is_close_friends: $("story-cf-check").checked,
          poll_question: $("story-poll-q").value.trim(),
          poll_a: $("story-poll-a").value.trim() || "Evet",
          poll_b: $("story-poll-b").value.trim() || "Hayir",
        },
      });
      closeAllModals();
      loadStories();
    } catch (e) { $("story-upload-status").textContent = "Hata: " + e.message; }
    finally { btn.disabled = false; }
  });

  function openStoryViewer(groupIdx) {
    state.svGroupIdx = groupIdx;
    state.svStoryIdx = 0;
    state.svPaused = false;
    $("story-viewer").classList.remove("hidden");
    renderCurrentStory();
  }

  function openStoryPreview() {
    const file = $("story-file-input").files[0];
    if (!file) return alert("Onizleme icin once bir fotograf veya video sec.");
    if (state._svPreviewUrl) { try { URL.revokeObjectURL(state._svPreviewUrl); } catch {} }
    const objUrl = URL.createObjectURL(file);
    state._svPreviewUrl = objUrl;
    const isVid = (file.type || "").startsWith("video/");
    const pq = $("story-poll-q").value.trim();
    const fakeStory = {
      id: -1,
      user_id: state.me.id,
      media_type: isVid ? "video" : "image",
      original_url: objUrl,
      caption: $("story-caption-input").value.trim(),
      overlay_text: $("story-overlay-input").value.trim(),
      song_start: state.storySong ? state.storySong.start : 0,
      lyrics_style: state.storyLyricsStyle || "classic",
      lyrics_pos: state.storyLyricsPos || "bottom",
      is_close_friends: $("story-cf-check").checked,
      song: state.storySong ? state.storySong.track : null,
      poll: pq ? { question: pq, opt_a: $("story-poll-a").value.trim() || "Evet", opt_b: $("story-poll-b").value.trim() || "Hayir", votes_a: 0, votes_b: 0, my_choice: null } : null,
      views_count: 0,
      likes_count: 0,
      liked: false,
      created_at: Math.floor(Date.now() / 1000),
    };
    state._savedStoryGroups = state.storyGroups;
    state.svPreviewMode = true;
    state.storyGroups = [{
      user_id: state.me.id,
      display_name: state.me.display_name,
      avatar_url: state.me.avatar_url || "",
      stories: [fakeStory],
    }];
    $("modal-story-create").classList.add("hidden");
    openStoryViewer(0);
  }

  function closeStoryViewer(reopenCreator = true) {
    clearInterval(state.svTimer);
    if ((state.audioMode !== "jam" && state.audioMode !== "radio")) stopAudio();
    $("sv-video").pause();
    $("story-viewer").classList.add("hidden");
    if (state.svPreviewMode) {
      state.svPreviewMode = false;
      state.storyGroups = state._savedStoryGroups || [];
      state._savedStoryGroups = null;
      if (state._svPreviewUrl) { try { URL.revokeObjectURL(state._svPreviewUrl); } catch {} state._svPreviewUrl = null; }
      if (reopenCreator) $("modal-story-create").classList.remove("hidden");
      return;
    }
    loadStories();
  }

  on("btn-story-preview", "click", openStoryPreview);
  on("sv-preview-back", "click", () => closeStoryViewer(true));
  on("sv-preview-publish", "click", () => {
    closeStoryViewer(true);
    $("btn-story-submit")?.click();
  });

  function setStoryPaused(paused) {
    state.svPaused = paused;
    const vid = $("sv-video");
    if (paused) {
      if (!vid.classList.contains("hidden")) vid.pause();
      if (audioEl.src) audioEl.pause();
    } else {
      if (!vid.classList.contains("hidden")) vid.play().catch(() => {});
      if (audioEl.src) audioEl.play().catch(() => {});
    }
  }

  let holdTimer = null;
  on("sv-stage", "pointerdown", (e) => {
    if (e.target.closest("#sv-poll-card")) return;
    holdTimer = setTimeout(() => { state.svHoldActive = true; setStoryPaused(true); }, 180);
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach((evt) => {
    on("sv-stage", evt, () => {
      clearTimeout(holdTimer);
      if (state.svHoldActive) { state.svHoldActive = false; setStoryPaused(false); }
    });
  });

  function renderPollWidget(story) {
    const card = $("sv-poll-card");
    if (!story.poll) { card.classList.add("hidden"); return; }
    card.classList.remove("hidden");
    $("sv-poll-q").textContent = story.poll.question;
    const btnA = $("sv-poll-btn-a");
    const btnB = $("sv-poll-btn-b");
    const total = (story.poll.votes_a || 0) + (story.poll.votes_b || 0);
    const showStats = Boolean(story.poll.my_choice) || story.user_id === state.me.id;
    if (showStats && total > 0) {
      const pA = Math.round((story.poll.votes_a / total) * 100);
      btnA.textContent = `${story.poll.opt_a} (${pA}%)`;
      btnB.textContent = `${story.poll.opt_b} (${100 - pA}%)`;
    } else {
      btnA.textContent = story.poll.opt_a;
      btnB.textContent = story.poll.opt_b;
    }
    btnA.classList.toggle("voted", story.poll.my_choice === "A");
    btnB.classList.toggle("voted", story.poll.my_choice === "B");
    btnA.onclick = async (e) => { e.stopPropagation(); Object.assign(story.poll, await api(`/api/stories/${story.id}/vote`, { method: "POST", body: { choice: "A" } })); renderPollWidget(story); };
    btnB.onclick = async (e) => { e.stopPropagation(); Object.assign(story.poll, await api(`/api/stories/${story.id}/vote`, { method: "POST", body: { choice: "B" } })); renderPollWidget(story); };
  }

  function renderCurrentStory() {
    clearInterval(state.svTimer);
    if ((state.audioMode !== "jam" && state.audioMode !== "radio")) stopAudio();
    state.svPaused = false;
    state.svElapsedMs = 0;

    const g = state.storyGroups[state.svGroupIdx];
    if (!g) return closeStoryViewer();
    const s = g.stories[state.svStoryIdx];
    if (!s) return closeStoryViewer();

    if (!state.svPreviewMode) api(`/api/stories/${s.id}/view`, { method: "POST" }).catch(() => {});
    $("sv-bars").innerHTML = g.stories.map((_, i) => `<div class="sv-bar"><div class="sv-bar-fill" style="width:${i < state.svStoryIdx ? 100 : 0}%"></div></div>`).join("");
    $("sv-avatar").innerHTML = avatarHTML(g);
    $("sv-name").textContent = g.display_name;
    $("sv-cf-badge").classList.toggle("hidden", !s.is_close_friends);
    $("sv-time").textContent = fmtTime(s.created_at);

    const isOwner = g.user_id === state.me.id;
    const isPrev = Boolean(state.svPreviewMode);
    if (isPrev) $("sv-time").textContent = "Onizleme";
    $("sv-delete-btn").classList.toggle("hidden", isPrev || (!isOwner && state.me.role !== "admin"));
    $("sv-footer-preview")?.classList.toggle("hidden", !isPrev);
    $("sv-footer-owner").classList.toggle("hidden", isPrev || !isOwner);
    $("sv-footer-guest").classList.toggle("hidden", isPrev || isOwner);
    $("sv-viewers-btn").textContent = `Gorenler (${s.views_count}) • ❤️ ${s.likes_count || 0}`;

    const likeBtn = $("sv-like-btn");
    likeBtn.textContent = s.liked ? "❤️" : "♡";
    likeBtn.classList.toggle("liked", Boolean(s.liked));
    likeBtn.onclick = async () => {
      const res = await api(`/api/stories/${s.id}/like`, { method: "POST" });
      s.liked = res.liked; s.likes_count = res.likes_count;
      likeBtn.textContent = s.liked ? "❤️" : "♡";
      likeBtn.classList.toggle("liked", s.liked);
    };

    $("sv-overlay-text").textContent = s.overlay_text || "";
    $("sv-overlay-text").classList.toggle("hidden", !s.overlay_text);
    $("sv-caption").textContent = s.caption || "";
    $("sv-caption").classList.toggle("hidden", !s.caption);
    renderPollWidget(s);

    const img = $("sv-img"), vid = $("sv-video");
    img.classList.add("hidden"); vid.classList.add("hidden"); vid.pause();
    if (s.media_type === "video") {
      vid.src = s.original_url;
      vid.muted = Boolean(s.song);
      vid.classList.remove("hidden");
      vid.play().catch(() => {});
      state.svDurationMs = 15000;
      vid.onloadedmetadata = () => { if (vid.duration && isFinite(vid.duration)) state.svDurationMs = Math.min(30000, Math.max(4000, vid.duration * 1000)); };
    } else {
      img.src = s.original_url;
      img.classList.remove("hidden");
      state.svDurationMs = s.song ? 15000 : 7000;
    }

    const overlay = $("sv-lyrics-overlay");
    overlay.className = "sv-lyrics-overlay hidden";
    $("sv-card-inner").classList.add("hidden");
    $("sv-lyrics-text-wrap").classList.remove("hidden");
    if (s.song) {
      const st = s.lyrics_style || "classic", pos = s.lyrics_pos || "bottom";
      if (st === "hidden") {
        playTrackSegment(s.song, s.song_start || 0, null, "segment");
      } else {
        overlay.classList.remove("hidden");
        overlay.classList.add(`pos-${pos}`, `style-${st}`);
        if (st === "card") {
          $("sv-lyrics-text-wrap").classList.add("hidden");
          $("sv-card-inner").classList.remove("hidden");
          $("sv-card-cover").src = s.song.thumbnail || "";
          $("sv-card-title").textContent = s.song.title;
          $("sv-card-artist").textContent = s.song.artist;
          playTrackSegment(s.song, s.song_start || 0, null, "segment");
        } else {
          $("sv-song-chip").textContent = `♪ ${s.song.title} — ${s.song.artist}`;
          playTrackSegment(s.song, s.song_start || 0, overlay, "segment");
        }
      }
    }

    const activeFill = $("sv-bars").querySelectorAll(".sv-bar-fill")[state.svStoryIdx];
    let lastTick = Date.now();
    state.svTimer = setInterval(() => {
      const now = Date.now();
      if (!state.svPaused) {
        state.svElapsedMs += now - lastTick;
        const pct = Math.min(100, (state.svElapsedMs / state.svDurationMs) * 100);
        if (activeFill) activeFill.style.width = `${pct}%`;
        if (pct >= 100) nextStory();
      }
      lastTick = now;
    }, 60);

    $("sv-delete-btn").onclick = async () => { await api(`/api/stories/${s.id}`, { method: "DELETE" }); closeStoryViewer(); };
    $("sv-viewers-btn").onclick = async () => {
      setStoryPaused(true);
      const { viewers } = await api(`/api/stories/${s.id}/viewers`);
      $("viewers-list").innerHTML = viewers.length
        ? viewers.map((v) => `<div class="list-row"><div class="row gap"><div class="avatar sm">${avatarHTML(v)}</div><span>${esc(v.display_name)}</span></div><span class="muted xs">${v.liked ? "❤️ " : ""}${fmtTime(v.viewed_at)}</span></div>`).join("")
        : `<div class="muted center xs">Henuz kimse gormedi.</div>`;
      $("modal-viewers").classList.remove("hidden");
    };
    $("sv-reply-send").onclick = async () => {
      const txt = $("sv-reply-input").value.trim();
      if (!txt) return;
      await api(`/api/messages/${g.user_id}`, { method: "POST", body: { text: txt, context_type: "story", context_text: "Hikayene yanit verdi" } });
      $("sv-reply-input").value = "";
      closeStoryViewer();
    };
  }

  function nextStory() {
    const g = state.storyGroups[state.svGroupIdx];
    if (g && state.svStoryIdx + 1 < g.stories.length) { state.svStoryIdx++; renderCurrentStory(); }
    else if (state.svGroupIdx + 1 < state.storyGroups.length) { state.svGroupIdx++; state.svStoryIdx = 0; renderCurrentStory(); }
    else closeStoryViewer();
  }
  function prevStory() {
    if (state.svStoryIdx > 0) { state.svStoryIdx--; renderCurrentStory(); }
    else if (state.svGroupIdx > 0) { state.svGroupIdx--; state.svStoryIdx = 0; renderCurrentStory(); }
  }
  on("sv-tap-next", "click", () => { if (!state.svHoldActive) nextStory(); });
  on("sv-tap-prev", "click", () => { if (!state.svHoldActive) prevStory(); });
  on("sv-close-btn", "click", closeStoryViewer);

  // ---------- SOHBET EKRANI (DM & GRUP) ----------
  async function loadChatExtras(chatKey) {
    try {
      const [themeRes, jamRes] = await Promise.all([
        api(`/api/chats/${encodeURIComponent(chatKey)}/theme`),
        api(`/api/chats/${encodeURIComponent(chatKey)}/jam`),
      ]);
      // Vurgu rengi artik Ayarlar sekmesinden yonetilir
      applyJamState(jamRes.jam);
      loadChatPlaylist();
    } catch {}
  }

  async function openDMChat(peer) {
    const chatKey = dmKey(state.me.id, peer.id);
    state.activeChat = { kind: "dm", id: peer.id, chatKey, peer };
    state.replyTo = null;
    state.viewOnceArmed = false;
    $("btn-view-once-toggle").classList.remove("active");
    showPeerTyping(false);
    $("reply-bar").classList.add("hidden");
    showPanel("chat");

    $("chat-peer-avatar").className = "avatar sm";
    $("chat-peer-avatar").innerHTML = avatarHTML(peer);
    $("chat-peer-dot").classList.toggle("hidden", !peer.online);
    $("chat-peer-name").textContent = peer.display_name;
    $("chat-peer-status").textContent = peer.is_bot ? "Bot" : (peer.online ? "Cevrimici" : "Cevrimdisi");

    const { messages } = await api(`/api/messages/${peer.id}`);
    state.messages = messages;
    renderMessages();
    loadChatExtras(chatKey);
    window.DMGram?.onChatChanged?.(state.activeChat);
    await api(`/api/messages/${peer.id}/read`, { method: "POST" }).catch(() => {});
    loadConversations();
  }

  async function openGroupChat(group) {
    const chatKey = `group:${group.id}`;
    state.activeChat = { kind: "group", id: group.id, chatKey, group };
    state.replyTo = null;
    state.viewOnceArmed = false;
    $("btn-view-once-toggle").classList.remove("active");
    showPeerTyping(false);
    $("reply-bar").classList.add("hidden");
    showPanel("chat");

    $("chat-peer-avatar").className = "avatar sm group-av";
    $("chat-peer-avatar").innerHTML = avatarHTML(group);
    $("chat-peer-dot").classList.add("hidden");
    $("chat-peer-name").textContent = group.name;
    $("chat-peer-status").textContent = `${group.member_count || ""} uye • Grup bilgisi`;

    const { messages } = await api(`/api/groups/${group.id}/messages`);
    state.messages = messages;
    renderMessages();
    loadChatExtras(chatKey);
    window.DMGram?.onChatChanged?.(state.activeChat);
  }

  on("btn-back-inbox", "click", () => {
    state.activeChat = null;
    state.activeJam = null;
    $("jam-bar").classList.add("hidden");
    if (state.audioMode !== "radio") stopAudio();
    showPeerTyping(false);
    showPanel("inbox");
    loadConversations();
  });

  on("chat-peer-trigger", "click", () => {
    if (!state.activeChat) return;
    if (state.activeChat.kind === "dm") openProfilePage(state.activeChat.id, "chat");
    else openGroupInfoModal(state.activeChat.id);
  });

  async function openGroupInfoModal(groupId) {
    const [{ group }, { users }] = await Promise.all([api(`/api/groups/${groupId}`), api("/api/users")]);
    const isAdmin = group.my_group_role === "admin" || state.me.role === "admin";
    $("gi-name-input").value = group.name;
    $("gi-name-input").disabled = !isAdmin;
    $("gi-save-name").classList.toggle("hidden", !isAdmin);
    $("gi-save-name").onclick = async () => {
      await api(`/api/groups/${groupId}`, { method: "PUT", body: { name: $("gi-name-input").value.trim() } });
      $("chat-peer-name").textContent = $("gi-name-input").value.trim();
      loadConversations();
    };

    const mIds = new Set(group.members.map((m) => m.id));
    $("gi-members-list").innerHTML = group.members.map((m) => `
      <div class="list-row">
        <div class="row gap">
          <div class="avatar sm">${avatarHTML(m)}</div>
          <div><div class="bold">${esc(m.display_name)} ${m.group_role === "admin" ? '<span class="grp-tag">Kurucu</span>' : ""}</div><div class="muted xs">@${esc(m.username)}</div></div>
        </div>
        ${isAdmin && m.id !== state.me.id ? `<button class="btn-danger sm gi-kick" data-uid="${m.id}" type="button">Cikar</button>` : ""}
      </div>`).join("");
    $("gi-members-list").querySelectorAll(".gi-kick").forEach((b) => {
      b.onclick = async () => { await api(`/api/groups/${groupId}/members/${b.dataset.uid}`, { method: "DELETE" }); openGroupInfoModal(groupId); };
    });

    const addable = users.filter((u) => !mIds.has(u.id));
    $("gi-add-wrap").classList.toggle("hidden", !isAdmin || !addable.length);
    $("gi-add-list").innerHTML = addable.map((u) => `
      <div class="list-row">
        <div class="row gap"><div class="avatar sm">${avatarHTML(u)}</div><span>${esc(u.display_name)}</span></div>
        <button class="btn-primary sm gi-add" data-uid="${u.id}" type="button">Ekle</button>
      </div>`).join("");
    $("gi-add-list").querySelectorAll(".gi-add").forEach((b) => {
      b.onclick = async () => { await api(`/api/groups/${groupId}/members`, { method: "POST", body: { user_id: Number(b.dataset.uid) } }); openGroupInfoModal(groupId); };
    });

    $("gi-leave-btn").onclick = async () => {
      if (!confirm("Bu gruptan ayrilmak istiyor musun?")) return;
      await api(`/api/groups/${groupId}/members/${state.me.id}`, { method: "DELETE" });
      closeAllModals();
      state.activeChat = null;
      showPanel("inbox");
      loadConversations();
    };
    $("modal-group-info").classList.remove("hidden");
  }

  // ---------- MESAJ RENDER + CIFT TIK ❤️ + KAYDIRARAK YANITLA + UZUN BASMA ----------
  function renderMessages() {
    const box = $("messages-box");
    const isGroup = state.activeChat?.kind === "group";
    const lastMyMsg = [...state.messages].reverse().find((m) => m.sender_id === state.me.id);

    let lastDateStr = "";
    let prevSenderId = null;

    box.innerHTML = state.messages.map((m, idx) => {
      const isMe = m.sender_id === state.me.id;
      const dStr = fmtDateDivider(m.created_at);
      const dateHTML = dStr !== lastDateStr ? `<div class="date-divider">${esc(dStr)}</div>` : "";
      const grouped = dStr === lastDateStr && prevSenderId === m.sender_id;
      lastDateStr = dStr;
      prevSenderId = m.sender_id;

      const nextMsg = state.messages[idx + 1];
      const showMeta = !nextMsg || nextMsg.sender_id !== m.sender_id || fmtDateDivider(nextMsg.created_at) !== dStr || (lastMyMsg && lastMyMsg.id === m.id);

      if (m.context_type === "call") {
        const [cMode, cStatus, cDurStr] = (m.context_text || "audio|missed|0").split("|");
        const isVid = cMode === "video";
        const isMissed = cStatus !== "completed";
        let cTitle = "";
        let cSub = "";
        if (cStatus === "completed") {
          cTitle = (isMe ? "Giden " : "Gelen ") + (isVid ? "goruntulu arama" : "sesli arama");
          cSub = fmtCallDur(Number(cDurStr || 0));
        } else if (cStatus === "rejected") {
          cTitle = isVid ? "Goruntulu arama" : "Sesli arama";
          cSub = isMe ? "Reddedildi" : "Reddettin";
        } else {
          cTitle = isVid ? "Cevapsiz goruntulu arama" : "Cevapsiz sesli arama";
          cSub = isMe ? "Cevaplanmadi" : "Geri aramak icin dokun";
        }
        const icoSvg = isVid
          ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 8-6 4 6 4V8Z"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>`
          : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>`;
        return `
          ${dateHTML}
          <div class="msg-row ${isMe ? "me" : "them"}" data-msg-id="${m.id}">
            <div class="msg-call-card ${isMissed ? "missed" : ""}" data-callback-mode="${isVid ? "video" : "audio"}">
              <div class="call-card-ico ${isMissed ? "missed" : ""}">${icoSvg}</div>
              <div class="call-card-body">
                <div class="call-card-title">${esc(cTitle)}</div>
                <div class="call-card-sub">${esc(cSub)} • ${fmtTime(m.created_at)}</div>
              </div>
            </div>
          </div>`;
      }

      let bodyHTML = "";
      if (m.view_once) {
        if (m.view_once_opened) {
          bodyHTML = `<div class="msg-view-once opened">○ Acildi (Tek seferlik fotograf)</div>`;
        } else {
          bodyHTML = `<div class="msg-view-once btn-open-once" data-msg-id="${m.id}">◉ Fotograf (1 kez goruntule)</div>`;
        }
      } else if (m.song) {
        bodyHTML = `
          <div class="msg-song-card">
            <img src="${esc(m.song.thumbnail)}" alt="" />
            <div class="track-meta">
              <div class="bold truncate">${esc(m.song.title)}</div>
              <div class="muted xs truncate">${esc(m.song.artist)}</div>
              <div class="msg-song-actions">
                <button class="mini-chip btn-play-msg-song" data-msg-id="${m.id}" type="button">▶ Dinle</button>
                <button class="mini-chip btn-jam-msg-song" data-msg-id="${m.id}" type="button">Jam Baslat</button>
              </div>
            </div>
          </div>`;
      } else if (m.sticker) {
        bodyHTML = `<div class="msg-sticker" data-sticker-id="${m.sticker.id}" data-sticker-url="${esc(m.sticker.image_url)}" data-sticker-name="${esc(m.sticker.name || "")}"><img src="${esc(m.sticker.image_url)}" alt="${esc(m.sticker.name || "Cikartma")}" loading="lazy" /></div>`;
      } else if (m.media) {
        if (m.media.media_type === "audio") {
          bodyHTML = `
            <div class="msg-voice">
              <button class="voice-play-btn" data-url="${esc(m.media.original_url)}" type="button">▶</button>
              <div class="voice-bars">${Array.from({ length: 16 }, (_, i) => `<span style="height:${30 + ((m.id * (i + 3) * 19) % 68)}%"></span>`).join("")}</div>
              <button class="voice-speed-btn" data-speed="1" type="button">1x</button>
            </div>`;
        } else if (m.media.media_type === "image") {
          bodyHTML = `
            <div class="msg-media" data-open-lb="${esc(m.media.original_url)}" data-lb-type="image" data-lb-name="${esc(m.media.filename)}">
              <img src="${esc(m.media.thumb_url)}" loading="lazy" alt="" />
            </div>
            <div class="msg-media-badge"><span>${fmtBytes(m.media.size)}</span><a href="${esc(m.media.original_url)}?download=1" download="${esc(m.media.filename)}">Orijinal Indir</a></div>`;
        } else if (m.media.media_type === "video") {
          bodyHTML = `
            <div class="msg-media"><video src="${esc(m.media.original_url)}" controls playsinline preload="metadata"></video></div>
            <div class="msg-media-badge"><span>Video • ${fmtBytes(m.media.size)}</span><a href="${esc(m.media.original_url)}?download=1" download="${esc(m.media.filename)}">Indir</a></div>`;
        }
      }

      const isMediaOnly = Boolean(((m.media && m.media.media_type !== "audio") || m.sticker) && !m.view_once && !m.text && !m.reply_to && !m.song);
      const reactHTML = m.reactions?.length
        ? `<div class="msg-reactions">${m.reactions.map((r) => `<span class="react-pill">${esc(r.emoji)}</span>`).join("")}</div>`
        : "";
      const seenTag = !isGroup && lastMyMsg && lastMyMsg.id === m.id && m.is_read ? `<span class="seen-txt">• Goruldu</span>` : "";
      const editTag = m.edited_at ? `<span>• duzenlendi</span>` : "";

      return `
        ${dateHTML}
        <div class="msg-row ${isMe ? "me" : "them"} ${grouped ? "grouped" : ""}" data-msg-id="${m.id}">
          ${isGroup && !isMe && !grouped ? `<div class="msg-sender-label">${esc(m.sender_name || "")}</div>` : ""}
          ${m.context_text ? `<div class="msg-context">${esc(m.context_text)}</div>` : ""}
          <div class="msg-bubble ${isMediaOnly ? "media-only" : ""}">
            ${m.reply_to ? `<div class="msg-reply-ref"><strong>${esc(m.reply_to.sender_name)}</strong><div>${esc(m.reply_to.text)}</div></div>` : ""}
            ${m.text ? `<div>${esc(m.text)}</div>` : ""}
            ${bodyHTML}
          </div>
          ${reactHTML}
          ${showMeta ? `<div class="msg-meta-row"><span>${fmtTime(m.created_at)}</span>${editTag}${seenTag}</div>` : ""}
        </div>`;
    }).join("");

    box.scrollTop = box.scrollHeight;
    bindMessageInteractions(box);
  }

  function bindMessageInteractions(box) {
    box.querySelectorAll(".msg-sticker").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!$("modal-msg-actions")?.classList.contains("hidden")) return;
        window.DMGram?.openStickerSaveSheet?.({
          id: Number(el.dataset.stickerId),
          image_url: el.dataset.stickerUrl,
          name: el.dataset.stickerName || "",
        });
      });
    });
    box.querySelectorAll(".msg-call-card").forEach((card) => {
      card.addEventListener("click", (e) => {
        e.stopPropagation();
        window.DMGram?.startCall?.(card.dataset.callbackMode || "audio");
      });
    });
    // Lightbox ac
    box.querySelectorAll("[data-open-lb]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        openLightbox(el.dataset.openLb, el.dataset.lbType, el.dataset.lbName, false);
      });
    });

    // Tek seferlik foto ac
    box.querySelectorAll(".btn-open-once").forEach((el) => {
      el.addEventListener("click", async (e) => {
        e.stopPropagation();
        const mid = Number(el.dataset.msgId);
        const ep = state.activeChat.kind === "group"
          ? `/api/group-messages/${mid}/open-once`
          : `/api/messages/${mid}/open-once`;
        try {
          const { media } = await api(ep, { method: "POST" });
          openLightbox(media.original_url, media.media_type, media.filename, true);
        } catch (err) {
          alert(err.message);
        }
      });
    });

    // Sohbet ici sarki karti: Dinle & Jam
    box.querySelectorAll(".btn-play-msg-song").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const msg = state.messages.find((x) => x.id === Number(b.dataset.msgId));
        if (!msg || !msg.song) return;
        if (audioEl.src.includes(msg.song.video_id) && !audioEl.paused) {
          audioEl.pause();
          b.textContent = "▶ Dinle";
        } else {
          playTrackSegment(msg.song, msg.song_start || 0, null, "full");
          b.textContent = "⏸ Durdur";
        }
      });
    });

    box.querySelectorAll(".btn-jam-msg-song").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const msg = state.messages.find((x) => x.id === Number(b.dataset.msgId));
        if (msg && msg.song) startJamWithTrack(msg.song, 0, true);
      });
    });

    // Sesli mesaj oynatici
    box.querySelectorAll(".voice-play-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const url = btn.dataset.url;
        const speedBtn = btn.parentElement.querySelector(".voice-speed-btn");
        if (state.activeVoiceAudio && state.activeVoiceBtn === btn) {
          if (state.activeVoiceAudio.paused) { state.activeVoiceAudio.play(); btn.textContent = "⏸"; }
          else { state.activeVoiceAudio.pause(); btn.textContent = "▶"; }
          return;
        }
        if (state.activeVoiceAudio) {
          state.activeVoiceAudio.pause();
          if (state.activeVoiceBtn) state.activeVoiceBtn.textContent = "▶";
        }
        const a = new Audio(url);
        a.playbackRate = Number(speedBtn?.dataset.speed || 1);
        state.activeVoiceAudio = a;
        state.activeVoiceBtn = btn;
        btn.textContent = "⏸";
        a.play().catch(() => { btn.textContent = "▶"; });
        a.onended = () => { btn.textContent = "▶"; state.activeVoiceAudio = null; state.activeVoiceBtn = null; };
      });
    });

    box.querySelectorAll(".voice-speed-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const speeds = [1, 1.5, 2];
        const next = speeds[(speeds.indexOf(Number(btn.dataset.speed)) + 1) % speeds.length];
        btn.dataset.speed = String(next);
        btn.textContent = `${next}x`;
        if (state.activeVoiceAudio && state.activeVoiceBtn === btn.parentElement.querySelector(".voice-play-btn")) {
          state.activeVoiceAudio.playbackRate = next;
        }
      });
    });

    // Cift tik ❤️ + Uzun basma aksiyon menusu + Saga kaydirarak yanitla
    box.querySelectorAll(".msg-row").forEach((row) => {
      const msgId = Number(row.dataset.msgId);
      let lastTap = 0;
      let pressTimer = null;
      let startX = 0;
      let swiping = false;

      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        openMessageActionSheet(msgId);
      });

      row.addEventListener("pointerdown", (e) => {
        if (e.target.closest("button, a, video")) return;
        startX = e.clientX;
        swiping = false;
        pressTimer = setTimeout(() => openMessageActionSheet(msgId), 420);
      });

      row.addEventListener("pointermove", (e) => {
        const dx = e.clientX - startX;
        if (Math.abs(dx) > 10) clearTimeout(pressTimer);
        if (dx > 14 && dx < 72) {
          swiping = true;
          row.style.transform = `translateX(${dx}px)`;
        }
      });

      const endTouch = (e) => {
        clearTimeout(pressTimer);
        if (swiping) {
          const dx = e.clientX - startX;
          row.style.transform = "";
          swiping = false;
          if (dx > 45) setReplyTarget(msgId);
          return;
        }
      };
      row.addEventListener("pointerup", endTouch);
      row.addEventListener("pointercancel", () => { clearTimeout(pressTimer); row.style.transform = ""; swiping = false; });

      row.addEventListener("click", (e) => {
        if (e.target.closest("button, a, video, [data-open-lb], .btn-open-once, .msg-sticker")) return;
        const now = Date.now();
        if (now - lastTap < 280) {
          sendReaction(msgId, "❤️");
          lastTap = 0;
        } else {
          lastTap = now;
        }
      });
    });
  }

  function setReplyTarget(msgId) {
    const msg = state.messages.find((x) => x.id === msgId);
    if (!msg) return;
    state.replyTo = msg;
    $("reply-bar-name").textContent = msg.sender_id === state.me.id ? "Kendine yanit" : (msg.sender_name || state.activeChat?.peer?.display_name || "");
    $("reply-bar-preview").textContent = msg.text || (msg.song ? `♪ ${msg.song.title}` : "Medya");
    $("reply-bar").classList.remove("hidden");
    $("message-input").focus();
  }

  async function sendReaction(msgId, emoji) {
    if (!state.activeChat) return;
    const ep = state.activeChat.kind === "group" ? `/api/group-messages/${msgId}/react` : `/api/messages/${msgId}/react`;
    await api(ep, { method: "POST", body: { emoji } }).catch(() => {});
  }

  function openMessageActionSheet(msgId) {
    const msg = state.messages.find((x) => x.id === msgId);
    if (!msg) return;
    state.actionTargetMsg = msg;
    const isMine = msg.sender_id === state.me.id;
    $("ma-copy").classList.toggle("hidden", !msg.text);
    $("ma-edit").classList.toggle("hidden", !(isMine && msg.text));
    const isDM = state.activeChat?.kind === "dm";
    $("ma-delete").classList.toggle("hidden", !(isMine || isDM || state.me.role === "admin"));
    $("modal-msg-actions").classList.remove("hidden");
  }

  $("ma-reacts")?.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", async () => {
      if (state.actionTargetMsg) await sendReaction(state.actionTargetMsg.id, b.dataset.emoji);
      closeModalEl($("modal-msg-actions"));
    });
  });

  on("ma-reply", "click", () => {
    if (state.actionTargetMsg) setReplyTarget(state.actionTargetMsg.id);
    closeModalEl($("modal-msg-actions"));
  });

  on("ma-copy", "click", () => {
    if (state.actionTargetMsg?.text && navigator.clipboard) {
      navigator.clipboard.writeText(state.actionTargetMsg.text).catch(() => {});
    }
    closeModalEl($("modal-msg-actions"));
  });

  on("ma-edit", "click", async () => {
    const msg = state.actionTargetMsg;
    closeModalEl($("modal-msg-actions"));
    if (!msg) return;
    const nextText = prompt("Mesaji duzenle:", msg.text);
    if (!nextText || !nextText.trim() || nextText.trim() === msg.text) return;
    const ep = state.activeChat.kind === "group" ? `/api/group-messages/${msg.id}` : `/api/messages/${msg.id}`;
    await api(ep, { method: "PUT", body: { text: nextText.trim() } }).catch((e) => alert(e.message));
  });

  on("ma-delete", "click", async () => {
    const msg = state.actionTargetMsg;
    closeModalEl($("modal-msg-actions"));
    if (!msg || !confirm("Bu mesaj herkesten silinsin mi?")) return;
    const ep = state.activeChat.kind === "group" ? `/api/group-messages/${msg.id}` : `/api/messages/${msg.id}`;
    await api(ep, { method: "DELETE" }).catch((e) => alert(e.message));
  });

  on("btn-cancel-reply", "click", () => { state.replyTo = null; $("reply-bar").classList.add("hidden"); });

  // ---------- MESAJ, SARKI, TEK SEFERLIK FOTO & SESLI MESAJ GONDERME ----------
  function syncComposerButtons() {
    const hasText = Boolean($("message-input").value.trim());
    $("btn-send-msg").classList.toggle("hidden", !hasText);
    $("btn-voice-rec").classList.toggle("hidden", hasText);
  }

  on("message-input", "input", () => {
    syncComposerButtons();
    if (!state.ws || state.ws.readyState !== 1 || !state.activeChat) return;
    const payload = state.activeChat.kind === "group"
      ? { type: "typing", group_id: state.activeChat.id, is_typing: true }
      : { type: "typing", to_user_id: state.activeChat.id, is_typing: true };
    state.ws.send(JSON.stringify(payload));
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      if (state.ws && state.ws.readyState === 1 && state.activeChat) {
        payload.is_typing = false;
        state.ws.send(JSON.stringify(payload));
      }
    }, 1500);
  });

  on("btn-view-once-toggle", "click", () => {
    state.viewOnceArmed = !state.viewOnceArmed;
    $("btn-view-once-toggle").classList.toggle("active", state.viewOnceArmed);
  });

  // SOHBETE SARKI GONDERME (CALISAN BAGLANTI)
  on("btn-chat-share-song", "click", () => {
    if (!state.activeChat) return;
    openMusicPicker(async (track, start) => {
      const ep = state.activeChat.kind === "group"
        ? `/api/groups/${state.activeChat.id}/messages`
        : `/api/messages/${state.activeChat.id}`;
      try {
        const res = await api(ep, {
          method: "POST",
          body: { text: "", song_id: track.video_id, song_start: start || 0, reply_to_id: state.replyTo?.id || null },
        });
        if (res && res.message) appendOrUpdateMessage(res.message);
        state.replyTo = null;
        $("reply-bar").classList.add("hidden");
      } catch (e) {
        alert("Sarki gonderilemedi: " + e.message);
      }
    }, "full", "Sohbete Sarki Gonder");
  });

  // SESLI MESAJ KAYDI & GONDERME
  on("btn-voice-rec", "click", async () => {
    if (!state.activeChat) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return alert("Mikrofon icin siteyi HTTPS (Render veya tunel) uzerinden acmalisin.");
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
      const pickedMime = candidates.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
      const mr = pickedMime ? new MediaRecorder(stream, { mimeType: pickedMime }) : new MediaRecorder(stream);

      state.voiceStream = stream;
      state.mediaRecorder = mr;
      state.voiceChunks = [];
      state.voiceMime = (mr.mimeType || pickedMime || "audio/webm").split(";")[0];
      state.voiceSeconds = 0;
      state.voiceCanceled = false;

      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) state.voiceChunks.push(ev.data);
      };

      mr.onstop = async () => {
        clearInterval(state.voiceTimer);
        if (state.voiceStream) state.voiceStream.getTracks().forEach((t) => t.stop());
        $("voice-rec-bar").classList.add("hidden");
        $("message-form").classList.remove("hidden");

        if (state.voiceCanceled || !state.voiceChunks.length || !state.activeChat) return;
        const blob = new Blob(state.voiceChunks, { type: state.voiceMime });
        if (blob.size < 200) return;

        const ext = state.voiceMime.includes("mp4") ? ".m4a" : (state.voiceMime.includes("ogg") ? ".ogg" : ".webm");
        const fname = `voice_${Date.now()}${ext}`;
        const wrap = $("upload-progress-wrap");
        wrap.classList.remove("hidden");
        $("upload-progress-text").textContent = "Sesli mesaj gonderiliyor...";
        try {
          const uploaded = await uploadFileChunked(blob, (p) => { $("upload-progress-fill").style.width = `${p}%`; }, fname, state.voiceMime);
          const ep = state.activeChat.kind === "group"
            ? `/api/groups/${state.activeChat.id}/messages`
            : `/api/messages/${state.activeChat.id}`;
          const res = await api(ep, { method: "POST", body: { text: "", media_id: uploaded.media_id, reply_to_id: state.replyTo?.id || null } });
          if (res && res.message) appendOrUpdateMessage(res.message);
          state.replyTo = null;
          $("reply-bar").classList.add("hidden");
        } catch (err) {
          alert("Ses gonderilemedi: " + err.message);
        } finally {
          wrap.classList.add("hidden");
        }
      };

      mr.start(250);
      $("message-form").classList.add("hidden");
      $("voice-rec-bar").classList.remove("hidden");
      $("voice-rec-time").textContent = "00:00";
      state.voiceTimer = setInterval(() => {
        state.voiceSeconds++;
        $("voice-rec-time").textContent = fmtSec(state.voiceSeconds);
      }, 1000);
    } catch (err) {
      alert("Mikrofon izni alinamadi: " + err.message);
    }
  });

  on("btn-voice-cancel", "click", () => {
    state.voiceCanceled = true;
    if (state.mediaRecorder && state.mediaRecorder.state !== "inactive") state.mediaRecorder.stop();
  });

  on("btn-voice-send", "click", () => {
    state.voiceCanceled = false;
    if (state.mediaRecorder && state.mediaRecorder.state !== "inactive") state.mediaRecorder.stop();
  });

  function appendOrUpdateMessage(msg) {
    if (!msg || !state.activeChat) return;
    if (state.activeChat.kind === "group" && msg.group_id !== state.activeChat.id) return;
    if (
      state.activeChat.kind === "dm" &&
      !((msg.sender_id === state.activeChat.id && msg.receiver_id === state.me.id) ||
        (msg.sender_id === state.me.id && msg.receiver_id === state.activeChat.id))
    ) return;
    const idx = state.messages.findIndex((x) => x.id === msg.id);
    if (idx >= 0) state.messages[idx] = msg;
    else state.messages.push(msg);
    renderMessages();
    loadConversations();
  }

  on("message-form", "submit", async (e) => {
    e.preventDefault();
    if (!state.activeChat) return;
    const text = $("message-input").value.trim();
    if (!text) return;
    const prevReply = state.replyTo;
    $("message-input").value = "";
    syncComposerButtons();
    state.replyTo = null;
    $("reply-bar").classList.add("hidden");
    const ep = state.activeChat.kind === "group"
      ? `/api/groups/${state.activeChat.id}/messages`
      : `/api/messages/${state.activeChat.id}`;
    try {
      const res = await api(ep, { method: "POST", body: { text, reply_to_id: prevReply ? prevReply.id : null } });
      if (res && res.message) appendOrUpdateMessage(res.message);
    } catch (err) {
      $("message-input").value = text;
      syncComposerButtons();
      if (prevReply) {
        state.replyTo = prevReply;
        $("reply-bar").classList.remove("hidden");
      }
      alert("Mesaj gonderilemedi: " + err.message);
    }
  });

  on("chat-file-input", "change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file || !state.activeChat) return;
    const isOnce = state.viewOnceArmed && (file.type || "").startsWith("image/");
    state.viewOnceArmed = false;
    $("btn-view-once-toggle").classList.remove("active");

    const wrap = $("upload-progress-wrap");
    const fill = $("upload-progress-fill");
    const txt = $("upload-progress-text");
    wrap.classList.remove("hidden");
    fill.style.width = "5%";
    txt.textContent = "Orijinal kalitede yukleniyor... (%0)";
    try {
      const uploaded = await uploadFileChunked(file, (pct) => {
        fill.style.width = `${pct}%`;
        txt.textContent = `Orijinal kalitede yukleniyor... (%${pct})`;
      });
      const ep = state.activeChat.kind === "group"
        ? `/api/groups/${state.activeChat.id}/messages`
        : `/api/messages/${state.activeChat.id}`;
      const res = await api(ep, { method: "POST", body: { text: "", media_id: uploaded.media_id, view_once: isOnce, reply_to_id: state.replyTo?.id || null } });
      if (res && res.message) appendOrUpdateMessage(res.message);
      state.replyTo = null;
      $("reply-bar").classList.add("hidden");
    } catch (err) {
      alert("Yukleme hatasi: " + err.message);
    } finally {
      wrap.classList.add("hidden");
    }
  });

  // ---------- INSTAGRAM TARZI MUZIK SECICI + WAVEFORM ----------
  function buildWaveform(seedStr, duration, startSec) {
    const box = $("mt-waveform");
    let seed = 0;
    for (let i = 0; i < seedStr.length; i++) seed = (seed * 31 + seedStr.charCodeAt(i)) % 997;
    const dur = Math.max(duration || 120, SEGMENT_LEN);
    const startRatio = startSec / dur;
    const endRatio = Math.min(1, (startSec + SEGMENT_LEN) / dur);
    let html = "";
    for (let i = 0; i < WF_BARS; i++) {
      const h = 24 + ((seed * (i + 7) * 17) % 74);
      const pos = i / WF_BARS;
      html += `<div class="wf-bar ${pos >= startRatio && pos <= endRatio ? "active" : ""}" style="height:${h}%"></div>`;
    }
    box.innerHTML = html;
  }

  async function openMusicPicker(callback, mode = "segment", title = "Muzik Sec") {
    if ((state.audioMode !== "jam" && state.audioMode !== "radio")) stopAudio();
    state.musicCallback = callback;
    state.musicMode = mode;
    state.musicDraft = null;
    $("music-modal-title").textContent = title;
    $("music-search-input").value = "";
    $("music-trimmer").classList.add("hidden");
    $("tab-music-cached").classList.add("active");
    $("tab-music-search").classList.remove("active");
    $("music-search-form").classList.add("hidden");
    $("modal-music").classList.remove("hidden");
    await loadCachedTracks();
  }

  async function loadCachedTracks() {
    $("music-status").textContent = "Sunucuda hazir sarkilar yukleniyor...";
    $("music-results").innerHTML = "";
    try {
      const { tracks } = await api("/api/music/cached");
      if (!tracks.length) {
        $("music-status").textContent = "Sunucuda henuz kayitli sarki yok. YouTube'da Ara sekmesinden ekle.";
        return;
      }
      $("music-status").textContent = `${tracks.length} sarki sunucuda hazir (aninda calar).`;
      renderMusicList(tracks, true);
    } catch (e) { $("music-status").textContent = e.message; }
  }

  function renderMusicList(items, alreadyPrepared) {
    $("music-results").innerHTML = items.map((r, i) => `
      <div class="music-item" data-idx="${i}">
        <img class="track-cover" src="${esc(r.thumbnail)}" alt="" />
        <div class="track-meta">
          <div class="bold truncate">${esc(r.title)}</div>
          <div class="muted xs truncate">${esc(r.artist)} • ${fmtSec(r.duration)}${alreadyPrepared ? " • Hazir" : ""}</div>
        </div>
      </div>`).join("");
    $("music-results").querySelectorAll(".music-item").forEach((el) => {
      el.addEventListener("click", () => {
        const it = items[Number(el.dataset.idx)];
        if (alreadyPrepared) showTrimmerForTrack(it);
        else selectAndPrepareTrack(it);
      });
    });
  }

  on("tab-music-cached", "click", () => {
    $("tab-music-cached").classList.add("active");
    $("tab-music-search").classList.remove("active");
    $("music-search-form").classList.add("hidden");
    loadCachedTracks();
  });
  on("tab-music-search", "click", () => {
    $("tab-music-search").classList.add("active");
    $("tab-music-cached").classList.remove("active");
    $("music-search-form").classList.remove("hidden");
    $("music-results").innerHTML = "";
    $("music-status").textContent = "Sarki adi veya sanatci yazip ara.";
    $("music-search-input").focus();
  });

  on("music-search-form", "submit", async (e) => {
    e.preventDefault();
    const q = $("music-search-input").value.trim();
    if (!q) return;
    $("music-status").textContent = "Araniyor...";
    $("music-results").innerHTML = "";
    $("music-trimmer").classList.add("hidden");
    try {
      const { results } = await api(`/api/music/search?q=${encodeURIComponent(q)}`);
      $("music-status").textContent = results.length ? `${results.length} sonuc bulundu.` : "Sonuc bulunamadi.";
      renderMusicList(results, false);
    } catch (err) { $("music-status").textContent = "Hata: " + err.message; }
  });

  async function selectAndPrepareTrack(item) {
    $("music-status").textContent = "Sunucu kontrol ediliyor / indiriliyor...";
    try {
      const { track } = await api("/api/music/prepare", { method: "POST", body: item });
      showTrimmerForTrack(track);
    } catch (err) { $("music-status").textContent = "Hata: " + err.message; }
  }

  function showTrimmerForTrack(track) {
    state.musicDraft = track;
    $("music-status").textContent = track.has_synced_lyrics ? "Senkronize sarki sozleri hazir." : "Sarki hazir (senkronize soz bulunamadi).";
    $("mt-cover").src = track.thumbnail || "";
    $("mt-title").textContent = track.title;
    $("mt-artist").textContent = track.artist;

    const isSegment = state.musicMode === "segment";
    $("mt-trim-wrap").classList.toggle("hidden", !isSegment);
    $("mt-confirm-btn").textContent = isSegment ? "Bu Kesiti Kullan" : "Bu Sarkiyi Sec";

    const maxStart = Math.max(0, (track.duration || 120) - SEGMENT_LEN);
    $("mt-slider").max = String(maxStart);
    $("mt-slider").value = "0";
    $("mt-time-label").textContent = `00:00 - ${fmtSec(SEGMENT_LEN)}`;
    $("mt-play-btn").textContent = "⏸";
    if (isSegment) buildWaveform(track.video_id, track.duration, 0);
    $("music-trimmer").classList.remove("hidden");
    playTrackSegment(track, 0, $("mt-lyrics-stage"), isSegment ? "segment" : "full");
  }

  on("mt-slider", "input", () => {
    const val = Number($("mt-slider").value);
    $("mt-time-label").textContent = `${fmtSec(val)} - ${fmtSec(val + SEGMENT_LEN)}`;
    if (state.musicDraft) buildWaveform(state.musicDraft.video_id, state.musicDraft.duration, val);
    state.audioLoopStart = val;
    state.audioLoopEnd = val + SEGMENT_LEN;
    audioEl.currentTime = val;
    renderLyricsAt($("mt-lyrics-stage"), state.activeLyrics, val);
  });
  on("mt-play-btn", "click", () => {
    if (audioEl.paused) { audioEl.play(); $("mt-play-btn").textContent = "⏸"; }
    else { audioEl.pause(); $("mt-play-btn").textContent = "▶"; }
  });
  on("mt-confirm-btn", "click", () => {
    if (!state.musicDraft) return;
    const start = state.musicMode === "segment" ? Number($("mt-slider").value || 0) : 0;
    const cb = state.musicCallback;
    const draft = state.musicDraft;
    if ((state.audioMode !== "jam" && state.audioMode !== "radio")) stopAudio();
    $("modal-music").classList.add("hidden");
    if (cb) cb(draft, start);
  });

  // ---------- ADMIN PANELI + DEPOLAMA & YEDEK ----------
  async function loadAdminUsers() {
    const { users } = await api("/api/admin/users");
    $("admin-users-list").innerHTML = users.map((u) => `
      <div class="list-row">
        <div class="truncate"><div class="bold truncate">${esc(u.display_name)} <span class="muted xs">(@${esc(u.username)})</span></div><div class="muted xs">Rol: ${esc(u.role)}</div></div>
        <div class="row gap-sm">
          <button class="btn-secondary sm adm-pw" data-uid="${u.id}" type="button">Sifre</button>
          ${u.id !== state.me.id ? `<button class="btn-danger sm adm-del" data-uid="${u.id}" type="button">Sil</button>` : ""}
        </div>
      </div>`).join("");
    $("admin-users-list").querySelectorAll(".adm-pw").forEach((b) => {
      b.onclick = async () => {
        const np = prompt("Yeni sifre (en az 4 karakter):");
        if (!np) return;
        try { await api(`/api/admin/users/${b.dataset.uid}/password`, { method: "POST", body: { password: np } }); $("admin-msg").textContent = "Sifre guncellendi."; }
        catch (e) { alert(e.message); }
      };
    });
    $("admin-users-list").querySelectorAll(".adm-del").forEach((b) => {
      b.onclick = async () => {
        if (!confirm("Bu kullanici silinsin mi?")) return;
        await api(`/api/admin/users/${b.dataset.uid}`, { method: "DELETE" });
        loadAdminUsers(); loadConversations();
      };
    });
  }

  async function loadAdminStorage() {
    const s = await api("/api/admin/storage");
    $("adm-storage-stats").innerHTML = `
      <div class="storage-box"><span class="muted xs">Muzik Onbellegi</span><strong>${fmtBytes(s.audio_bytes)}</strong><span class="muted xs">${s.track_count} sarki</span></div>
      <div class="storage-box"><span class="muted xs">Foto / Video / Ses</span><strong>${fmtBytes(s.media_bytes)}</strong></div>
      <div class="storage-box"><span class="muted xs">Veritabani</span><strong>${fmtBytes(s.db_bytes)}</strong><span class="muted xs">${s.user_count} kullanici</span></div>
      <div class="storage-box"><span class="muted xs">Toplam Kullanim</span><strong>${fmtBytes(s.total_bytes)}</strong></div>
    `;
  }

  on("btn-open-admin", "click", () => {
    closeAllModals();
    $("admin-msg").textContent = "";
    $("admin-storage-msg").textContent = "";
    $("tab-adm-users").classList.add("active");
    $("tab-adm-storage").classList.remove("active");
    $("pane-adm-users").classList.remove("hidden");
    $("pane-adm-storage").classList.add("hidden");
    loadAdminUsers();
    $("modal-admin").classList.remove("hidden");
  });

  on("tab-adm-users", "click", () => {
    $("tab-adm-users").classList.add("active");
    $("tab-adm-storage").classList.remove("active");
    $("pane-adm-users").classList.remove("hidden");
    $("pane-adm-storage").classList.add("hidden");
    loadAdminUsers();
  });
  on("tab-adm-storage", "click", () => {
    $("tab-adm-storage").classList.add("active");
    $("tab-adm-users").classList.remove("active");
    $("pane-adm-storage").classList.remove("hidden");
    $("pane-adm-users").classList.add("hidden");
    loadAdminStorage();
  });

  on("btn-adm-clean-audio", "click", async () => {
    const res = await api("/api/admin/cleanup-audio", { method: "POST" });
    $("admin-storage-msg").textContent = `${res.removed} eski sarki temizlendi.`;
    loadAdminStorage();
  });

  on("btn-adm-backup-db", "click", async () => {
    try {
      const res = await fetch("/api/admin/backup-db", { headers: { Authorization: `Bearer ${state.token}` } });
      if (!res.ok) throw new Error("Indirilemedi");
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "dmgram_backup.db";
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      $("admin-storage-msg").textContent = e.message;
    }
  });

  on("admin-add-form", "submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/admin/users", {
        method: "POST",
        body: { username: $("adm-user").value.trim(), display_name: $("adm-name").value.trim(), password: $("adm-pass").value, role: $("adm-role").value },
      });
      $("adm-user").value = ""; $("adm-name").value = ""; $("adm-pass").value = "";
      $("admin-msg").textContent = "Kullanici eklendi.";
      loadAdminUsers(); loadConversations();
    } catch (err) { $("admin-msg").textContent = err.message; }
  });

  // ---------- LIGHTBOX ----------
  function openLightbox(url, type, filename, isViewOnce = false) {
    $("lb-download").classList.toggle("hidden", isViewOnce);
    $("lb-once-banner").classList.toggle("hidden", !isViewOnce);
    $("lb-download").href = `${url}?download=1`;
    $("lb-download").setAttribute("download", filename || "dosya");
    $("lb-img").classList.add("hidden");
    $("lb-video").classList.add("hidden");
    if (type === "video") { $("lb-video").src = url; $("lb-video").classList.remove("hidden"); }
    else { $("lb-img").src = url; $("lb-img").classList.remove("hidden"); }
    $("lightbox").classList.remove("hidden");
  }

  window.DMGram = {
    state, $, on, esc, api, audioEl, showPanel,
    renderLyricsAt, playTrackSegment, closeStoryViewer, notifyListening, loadNotes,
    openMusicPicker, closeModalEl, closeAllModals, stopAudio, fmtSec, fmtTime, fmtBytes, uploadFileChunked, openProfilePage, openDMChat, syncMyAvatars, appendOrUpdateMessage, avatarHTML, logout,
    sendWS: (obj) => { if (state.ws && state.ws.readyState === 1) { state.ws.send(JSON.stringify(obj)); return true; } return false; },
  };

  boot();
})();
