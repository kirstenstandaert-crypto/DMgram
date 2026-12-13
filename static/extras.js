(() => {
  const G = window.DMGram;
  if (!G) return;
  const { state, $, on, esc, api, audioEl, showPanel, renderLyricsAt, notifyListening, loadNotes, closeModalEl, fmtSec } = G;

  // ---------- DURUM ----------
  const extra = {
    stickers: [],
    stickerImg: null,
    stickerShape: "rounded", // square | rounded | circle
    radioTracks: [],
    radioIndex: -1,
    radioShuffle: true,
    radioAutoNote: localStorage.getItem("dmgram_radio_auto_note") === "1",
    radioSeeking: false,
    musicReturnTo: "inbox",
  };

  // ---------- MINI OYNATICI ----------
  function syncMiniPlayer() {
    const bar = $("global-mini-player");
    if (!bar) return;
    const track = extra.radioTracks[extra.radioIndex];
    const musicOpen = !$("music-panel").classList.contains("hidden");
    const active = state.audioMode === "radio" && Boolean(track) && !musicOpen;
    bar.classList.toggle("hidden", !active);
    if (track) {
      $("gmp-cover").src = track.thumbnail || "";
      $("gmp-title").textContent = track.title;
      $("gmp-sub").textContent = `${track.artist}${extra.radioShuffle ? " • Radyo" : ""}`;
      $("gmp-play-btn").textContent = audioEl.paused ? "▶" : "⏸";
    }
  }

  G.onShowPanel = (panelName) => {
    $("music-panel")?.classList.toggle("hidden", panelName !== "music");
    $("nav-inbox")?.classList.toggle("active", panelName === "inbox");
    $("nav-dm")?.classList.remove("active");
    $("nav-music")?.classList.toggle("active", panelName === "music");
    syncMiniPlayer();
  };

  G.onAudioModeChanged = () => syncMiniPlayer();

  // ---------- MUZIK & RADYO PANELI ----------
  async function openMusicHub(returnTo = "inbox") {
    extra.musicReturnTo = returnTo;
    showPanel("music");
    const toggle = $("mp-share-note-toggle");
    if (toggle) toggle.checked = extra.radioAutoNote;
    $("mp-shuffle-btn")?.classList.toggle("active", extra.radioShuffle);
    await loadRadioLibrary();
    syncRadioStage();
  }

  async function loadRadioLibrary() {
    const status = $("mp-lib-status");
    if (status) status.textContent = "Sunucudaki sarkilar yukleniyor...";
    try {
      const { tracks } = await api("/api/music/cached");
      const currentVid = extra.radioTracks[extra.radioIndex]?.video_id;
      extra.radioTracks = tracks || [];
      if (currentVid) {
        extra.radioIndex = extra.radioTracks.findIndex((t) => t.video_id === currentVid);
      }
      if (status) {
        status.textContent = extra.radioTracks.length
          ? `${extra.radioTracks.length} sarki sunucuda hazir (aninda calar).`
          : "Henuz kayitli sarki yok. Asagidan YouTube'da arayip ilk sarkini cal.";
      }
      renderRadioList();
    } catch (e) {
      if (status) status.textContent = e.message;
    }
  }

  function renderRadioList() {
    const box = $("mp-track-list");
    if (!box) return;
    if (!extra.radioTracks.length) {
      box.innerHTML = "";
      return;
    }
    const currVid = extra.radioTracks[extra.radioIndex]?.video_id;
    box.innerHTML = extra.radioTracks.map((t, i) => `
      <div class="music-item ${t.video_id === currVid && state.audioMode === "radio" ? "playing-item" : ""}" data-ridx="${i}">
        <img class="track-cover" src="${esc(t.thumbnail)}" alt="" />
        <div class="track-meta">
          <div class="bold truncate">${esc(t.title)}</div>
          <div class="muted xs truncate">${esc(t.artist)} • ${fmtSec(t.duration)}</div>
        </div>
        <span class="accent-txt xs bold">${t.video_id === currVid && state.audioMode === "radio" ? "♫" : "▶"}</span>
      </div>
    `).join("");

    box.querySelectorAll("[data-ridx]").forEach((el) => {
      el.addEventListener("click", () => playRadioAt(Number(el.dataset.ridx)));
    });
  }

  function syncRadioStage() {
    const track = extra.radioTracks[extra.radioIndex];
    const emptyEl = $("mp-empty-stage");
    const cardEl = $("mp-now-card");
    if (!track) {
      emptyEl?.classList.remove("hidden");
      cardEl?.classList.add("hidden");
      return;
    }
    emptyEl?.classList.add("hidden");
    cardEl?.classList.remove("hidden");
    $("mp-bg").style.backgroundImage = track.thumbnail ? `url("${track.thumbnail}")` : "";
    $("mp-cover").src = track.thumbnail || "";
    $("mp-title").textContent = track.title;
    $("mp-artist").textContent = track.artist;
    $("mp-play-btn").textContent = audioEl.paused ? "▶" : "⏸";
    renderLyricsAt($("mp-lyrics-stage"), track.lyrics || [], audioEl.currentTime || 0);
    renderRadioList();
    syncMiniPlayer();
  }

  async function shareTrackToNote(track, silent = true) {
    if (!track) return;
    try {
      await api("/api/notes", {
        method: "POST",
        body: { text: "🎧 Dinliyor", song_id: track.video_id, song_start: 0 },
      });
      await loadNotes();
      if (!silent) {
        const msg = $("mp-note-feedback");
        if (msg) {
          msg.textContent = "Notta paylasildi: 🎧 Dinliyor";
          setTimeout(() => { msg.textContent = ""; }, 2500);
        }
      }
    } catch (e) {
      if (!silent) alert(e.message);
    }
  }

  function playRadioAt(index) {
    if (!extra.radioTracks.length) return;
    const len = extra.radioTracks.length;
    extra.radioIndex = ((index % len) + len) % len;
    const track = extra.radioTracks[extra.radioIndex];

    state.audioMode = "radio";
    state.activeLyrics = track.lyrics || [];
    state.activeLyricsStageEl = $("mp-lyrics-stage");

    audioEl.src = track.audio_url;
    audioEl.onloadedmetadata = () => {
      audioEl.currentTime = 0;
      $("mp-seek").max = String(Math.floor(audioEl.duration || track.duration || 180));
      $("mp-dur-time").textContent = fmtSec(audioEl.duration || track.duration || 0);
      audioEl.play().catch(() => {});
      notifyListening(track);
      syncRadioStage();
    };
    syncRadioStage();
    if (extra.radioAutoNote) shareTrackToNote(track, true);
  }

  function playNextRadio(dir = 1) {
    if (!extra.radioTracks.length) return;
    if (extra.radioShuffle && extra.radioTracks.length > 1) {
      let next = extra.radioIndex;
      while (next === extra.radioIndex) {
        next = Math.floor(Math.random() * extra.radioTracks.length);
      }
      playRadioAt(next);
    } else {
      playRadioAt(extra.radioIndex + dir);
    }
  }

  function toggleRadioPlay() {
    if (!extra.radioTracks.length) return;
    if (state.audioMode !== "radio" || !audioEl.src) {
      playRadioAt(extra.radioIndex >= 0 ? extra.radioIndex : 0);
      return;
    }
    if (audioEl.paused) {
      audioEl.play().catch(() => {});
      notifyListening(extra.radioTracks[extra.radioIndex]);
    } else {
      audioEl.pause();
      notifyListening(null);
    }
    syncRadioStage();
  }

  // Ses olaylarini Radyo ile senkron tut
  audioEl.addEventListener("timeupdate", () => {
    if (state.audioMode !== "radio") return;
    const track = extra.radioTracks[extra.radioIndex];
    if (!track) return;
    renderLyricsAt($("mp-lyrics-stage"), track.lyrics || [], audioEl.currentTime);
    if (!extra.radioSeeking && isFinite(audioEl.duration)) {
      $("mp-seek").max = String(Math.floor(audioEl.duration));
      $("mp-seek").value = String(Math.floor(audioEl.currentTime));
      $("mp-curr-time").textContent = fmtSec(audioEl.currentTime);
      $("mp-dur-time").textContent = fmtSec(audioEl.duration);
    }
  });

  audioEl.addEventListener("play", () => {
    if (state.audioMode === "radio") {
      if ($("mp-play-btn")) $("mp-play-btn").textContent = "⏸";
      if ($("gmp-play-btn")) $("gmp-play-btn").textContent = "⏸";
    }
  });

  audioEl.addEventListener("pause", () => {
    if (state.audioMode === "radio") {
      if ($("mp-play-btn")) $("mp-play-btn").textContent = "▶";
      if ($("gmp-play-btn")) $("gmp-play-btn").textContent = "▶";
    }
  });

  audioEl.addEventListener("ended", () => {
    if (state.audioMode === "radio" && extra.radioTracks.length) {
      playNextRadio(1);
    }
  });

  // Radyo / Muzik Butonlari
  on("nav-music", "click", () => openMusicHub("inbox"));
  on("btn-back-music", "click", () => {
    const dest = extra.musicReturnTo === "chat" && state.activeChat ? "chat" : "inbox";
    showPanel(dest);
  });
  on("mp-play-btn", "click", toggleRadioPlay);
  on("mp-prev-btn", "click", () => playNextRadio(-1));
  on("mp-next-btn", "click", () => playNextRadio(1));
  on("mp-start-radio-btn", "click", () => {
    if (!extra.radioTracks.length) return alert("Once asagidan bir sarki ara ve ekle.");
    extra.radioShuffle = true;
    $("mp-shuffle-btn")?.classList.add("active");
    playRadioAt(Math.floor(Math.random() * extra.radioTracks.length));
  });
  on("mp-shuffle-btn", "click", () => {
    extra.radioShuffle = !extra.radioShuffle;
    $("mp-shuffle-btn")?.classList.toggle("active", extra.radioShuffle);
    syncMiniPlayer();
  });
  on("mp-seek", "input", () => { extra.radioSeeking = true; $("mp-curr-time").textContent = fmtSec($("mp-seek").value); });
  on("mp-seek", "change", () => {
    extra.radioSeeking = false;
    if (state.audioMode === "radio") audioEl.currentTime = Number($("mp-seek").value || 0);
  });

  on("mp-share-note-toggle", "change", (e) => {
    extra.radioAutoNote = e.target.checked;
    localStorage.setItem("dmgram_radio_auto_note", extra.radioAutoNote ? "1" : "0");
    if (extra.radioAutoNote && state.audioMode === "radio" && extra.radioTracks[extra.radioIndex]) {
      shareTrackToNote(extra.radioTracks[extra.radioIndex], false);
    }
  });

  on("mp-share-note-once", "click", () => {
    const track = extra.radioTracks[extra.radioIndex];
    if (!track) return alert("Once bir sarki cal.");
    shareTrackToNote(track, false);
  });

  // Mini oynatici butonlari
  on("gmp-info", "click", () => {
    const ret = !$("chat-panel").classList.contains("hidden") ? "chat" : "inbox";
    openMusicHub(ret);
  });
  on("gmp-play-btn", "click", (e) => { e.stopPropagation(); toggleRadioPlay(); });
  on("gmp-next-btn", "click", (e) => { e.stopPropagation(); playNextRadio(1); });
  on("gmp-close-btn", "click", (e) => {
    e.stopPropagation();
    G.stopAudio();
    syncMiniPlayer();
  });

  // Muzik Paneli Ici YouTube Arama
  on("mp-search-form", "submit", async (e) => {
    e.preventDefault();
    const q = $("mp-search-input").value.trim();
    if (!q) return;
    const status = $("mp-search-status");
    const box = $("mp-search-results");
    status.textContent = "YouTube'da araniyor...";
    box.innerHTML = "";
    try {
      const { results } = await api(`/api/music/search?q=${encodeURIComponent(q)}`);
      status.textContent = results.length ? `${results.length} sonuc bulundu (tiklayinca calar).` : "Sonuc bulunamadi.";
      box.innerHTML = results.map((r, i) => `
        <div class="music-item" data-sidx="${i}">
          <img class="track-cover" src="${esc(r.thumbnail)}" alt="" />
          <div class="track-meta">
            <div class="bold truncate">${esc(r.title)}</div>
            <div class="muted xs truncate">${esc(r.artist)} • ${fmtSec(r.duration)}</div>
          </div>
          <span class="accent-txt xs bold">Cal</span>
        </div>
      `).join("");
      box.querySelectorAll("[data-sidx]").forEach((el) => {
        el.addEventListener("click", async () => {
          const item = results[Number(el.dataset.sidx)];
          status.textContent = "Sunucuya indiriliyor / hazirlaniyor...";
          try {
            const { track } = await api("/api/music/prepare", { method: "POST", body: item });
            status.textContent = `Hazir: ${track.title}`;
            box.innerHTML = "";
            $("mp-search-input").value = "";
            await loadRadioLibrary();
            const idx = extra.radioTracks.findIndex((t) => t.video_id === track.video_id);
            playRadioAt(idx >= 0 ? idx : 0);
          } catch (err) {
            status.textContent = "Hata: " + err.message;
          }
        });
      });
    } catch (err) {
      status.textContent = "Hata: " + err.message;
    }
  });

  // ---------- CIKARTMA CEKMECESI, PAKETLER & SOHBETTEN KAYDETME ----------
  let stickerPacks = [];
  let selectedPackFilter = "all"; // "all" | "none" | number(pack_id)
  let inspectSticker = null;

  function fillPackSelect(selEl, selectedVal = "") {
    if (!selEl) return;
    let html = `<option value="">Genel (Paketsiz)</option>`;
    stickerPacks.forEach((p) => {
      html += `<option value="${p.id}">${esc(p.name)} (${p.count})</option>`;
    });
    selEl.innerHTML = html;
    selEl.value = selectedVal ? String(selectedVal) : "";
  }

  function renderPackFilterBar() {
    const bar = $("sticker-pack-bar");
    if (!bar) return;
    const ungroupedCount = extra.stickers.filter((s) => !s.pack_id).length;
    let html = `
      <button type="button" class="chip ${selectedPackFilter === "all" ? "active" : ""}" data-pfilter="all">Tumu (${extra.stickers.length})</button>
      <button type="button" class="chip ${selectedPackFilter === "none" ? "active" : ""}" data-pfilter="none">Genel (${ungroupedCount})</button>
    `;
    stickerPacks.forEach((p) => {
      html += `<button type="button" class="chip ${selectedPackFilter === p.id ? "active" : ""}" data-pfilter="${p.id}">${esc(p.name)} (${p.count})</button>`;
    });
    bar.innerHTML = html;
    bar.querySelectorAll("[data-pfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const v = btn.dataset.pfilter;
        selectedPackFilter = (v === "all" || v === "none") ? v : Number(v);
        renderPackFilterBar();
        renderStickerGrid();
      });
    });
  }

  function renderStickerGrid() {
    const grid = $("sticker-grid");
    if (!grid) return;
    const list = extra.stickers.filter((st) => {
      if (selectedPackFilter === "all") return true;
      if (selectedPackFilter === "none") return !st.pack_id;
      return st.pack_id === selectedPackFilter;
    });
    if (!list.length) {
      grid.innerHTML = `<div class="muted xs center" style="grid-column:1/-1;padding:22px 0;">Bu alanda cikartma yok. "+ Olustur"dan yeni yap veya sohbetteki cikartmalara dokunup ekle.</div>`;
      return;
    }
    grid.innerHTML = list.map((st) => `
      <div class="sticker-cell" data-stk-id="${st.id}">
        <img src="${esc(st.image_url)}" alt="${esc(st.name)}" loading="lazy" />
        <button class="stk-del-btn" data-del-id="${st.id}" type="button" title="Cikartmalarimdan Kaldir">✕</button>
      </div>`).join("");

    grid.querySelectorAll(".sticker-cell").forEach((cell) => {
      cell.addEventListener("click", async (e) => {
        if (e.target.closest(".stk-del-btn")) return;
        if (!state.activeChat) return;
        const sid = Number(cell.dataset.stkId);
        closeModalEl($("modal-stickers"));
        const epUrl = state.activeChat.kind === "group"
          ? `/api/groups/${state.activeChat.id}/messages`
          : `/api/messages/${state.activeChat.id}`;
        try {
          const res = await api(epUrl, {
            method: "POST",
            body: { text: "", sticker_id: sid, reply_to_id: state.replyTo?.id || null },
          });
          if (res && res.message && G.appendOrUpdateMessage) G.appendOrUpdateMessage(res.message);
          state.replyTo = null;
          $("reply-bar")?.classList.add("hidden");
        } catch (err) {
          alert("Cikartma gonderilemedi: " + err.message);
        }
      });
    });

    grid.querySelectorAll(".stk-del-btn").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm("Bu cikartma hesabindan kaldirilsin mi?")) return;
        await api(`/api/stickers/${btn.dataset.delId}`, { method: "DELETE" });
        loadStickers();
      });
    });
  }

  function renderPacksManager() {
    const box = $("stk-packs-list");
    if (!box) return;
    if (!stickerPacks.length) {
      box.innerHTML = `<div class="muted xs center mt-sm">Henuz cikartma paketin yok. Yukaridan ilk paketini olustur.</div>`;
      return;
    }
    box.innerHTML = stickerPacks.map((p) => `
      <div class="list-row">
        <div class="row gap flex1 truncate">
          <div class="stk-pack-thumb">${p.cover_url ? `<img src="${esc(p.cover_url)}" alt="" />` : "★"}</div>
          <div class="truncate">
            <div class="bold truncate">${esc(p.name)}</div>
            <div class="muted xs">${p.count} cikartma</div>
          </div>
        </div>
        <div class="row gap-sm">
          <button class="btn-secondary sm pk-open-btn" data-pid="${p.id}" type="button">Ac</button>
          <button class="btn-danger sm pk-del-btn" data-pid="${p.id}" type="button">Sil</button>
        </div>
      </div>`).join("");

    box.querySelectorAll(".pk-open-btn").forEach((b) => {
      b.addEventListener("click", () => {
        selectedPackFilter = Number(b.dataset.pid);
        switchStickerTab("list");
      });
    });
    box.querySelectorAll(".pk-del-btn").forEach((b) => {
      b.addEventListener("click", async () => {
        if (!confirm("Paket silinsin mi? Icindeki cikartmalar Genel listesine tasinir.")) return;
        const pid = Number(b.dataset.pid);
        await api(`/api/sticker-packs/${pid}`, { method: "DELETE" });
        if (selectedPackFilter === pid) selectedPackFilter = "all";
        loadStickers();
      });
    });
  }

  async function loadStickers() {
    try {
      const data = await api("/api/stickers");
      extra.stickers = data.stickers || [];
      stickerPacks = data.packs || [];
      if (typeof selectedPackFilter === "number" && !stickerPacks.some((p) => p.id === selectedPackFilter)) {
        selectedPackFilter = "all";
      }
      renderPackFilterBar();
      renderStickerGrid();
      renderPacksManager();
      fillPackSelect($("stk-pack-select"), typeof selectedPackFilter === "number" ? selectedPackFilter : "");
    } catch (e) {
      if ($("sticker-grid")) {
        $("sticker-grid").innerHTML = `<div class="muted xs center" style="grid-column:1/-1;">${esc(e.message)}</div>`;
      }
    }
  }

  function switchStickerTab(tab) {
    $("tab-stk-list")?.classList.toggle("active", tab === "list");
    $("tab-stk-packs")?.classList.toggle("active", tab === "packs");
    $("tab-stk-create")?.classList.toggle("active", tab === "create");
    $("pane-stk-list")?.classList.toggle("hidden", tab !== "list");
    $("pane-stk-packs")?.classList.toggle("hidden", tab !== "packs");
    $("pane-stk-create")?.classList.toggle("hidden", tab !== "create");
    if (tab === "create") {
      fillPackSelect($("stk-pack-select"), typeof selectedPackFilter === "number" ? selectedPackFilter : "");
      drawStickerPreview();
    } else {
      loadStickers();
    }
  }

  G.onStickerUpdated = () => {
    if (!$("modal-stickers")?.classList.contains("hidden")) loadStickers();
  };

  function drawStickerPreview() {
    const canvas = $("stk-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const W = 512, H = 512;
    ctx.clearRect(0, 0, W, H);

    ctx.save();
    ctx.beginPath();
    if (extra.stickerShape === "circle") {
      ctx.arc(W / 2, H / 2, W / 2 - 8, 0, Math.PI * 2);
    } else if (extra.stickerShape === "rounded") {
      const r = 84, p = 8;
      ctx.moveTo(p + r, p);
      ctx.lineTo(W - p - r, p);
      ctx.quadraticCurveTo(W - p, p, W - p, p + r);
      ctx.lineTo(W - p, H - p - r);
      ctx.quadraticCurveTo(W - p, H - p, W - p - r, H - p);
      ctx.lineTo(p + r, H - p);
      ctx.quadraticCurveTo(p, H - p, p, H - p - r);
      ctx.lineTo(p, p + r);
      ctx.quadraticCurveTo(p, p, p + r, p);
    } else {
      ctx.rect(8, 8, W - 16, H - 16);
    }
    ctx.closePath();
    ctx.clip();

    if (extra.stickerImg) {
      const img = extra.stickerImg;
      const scale = Math.max(W / img.width, H / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    } else {
      ctx.fillStyle = "#1E2129";
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = "#9297A1";
      ctx.font = "600 28px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Fotograf Sec", W / 2, H / 2 + 10);
    }

    const caption = ($("stk-caption-input")?.value || "").trim();
    if (caption) {
      ctx.font = "900 54px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.lineWidth = 10;
      ctx.strokeStyle = "#08090D";
      ctx.strokeText(caption, W / 2, H - 34, W - 48);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(caption, W / 2, H - 34, W - 48);
    }
    ctx.restore();
  }

  on("btn-chat-stickers", "click", () => {
    $("modal-stickers")?.classList.remove("hidden");
    switchStickerTab("list");
  });
  on("tab-stk-list", "click", () => switchStickerTab("list"));
  on("tab-stk-packs", "click", () => switchStickerTab("packs"));
  on("tab-stk-create", "click", () => switchStickerTab("create"));

  on("stk-pack-create-form", "submit", async (e) => {
    e.preventDefault();
    const inp = $("stk-pack-name-input");
    const name = (inp.value || "").trim();
    if (!name) return;
    try {
      await api("/api/sticker-packs", { method: "POST", body: { name } });
      inp.value = "";
      loadStickers();
    } catch (err) {
      alert(err.message);
    }
  });

  on("stk-file-input", "change", (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => { extra.stickerImg = img; drawStickerPreview(); };
      img.src = reader.result;
    };
    reader.readAsDataURL(f);
  });

  on("stk-caption-input", "input", drawStickerPreview);

  $("stk-shape-pills")?.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => {
      extra.stickerShape = c.dataset.shape;
      $("stk-shape-pills").querySelectorAll(".chip").forEach((x) => x.classList.toggle("active", x === c));
      drawStickerPreview();
    });
  });

  on("btn-stk-save", "click", async () => {
    if (!extra.stickerImg) return alert("Once bir fotograf sec.");
    const btn = $("btn-stk-save");
    const status = $("stk-create-status");
    btn.disabled = true;
    status.textContent = "Cikartma olusturuluyor...";
    try {
      const canvas = $("stk-canvas");
      const blob = await new Promise((resolve) => {
        canvas.toBlob((b) => {
          if (b) return resolve(b);
          canvas.toBlob((b2) => resolve(b2), "image/png");
        }, "image/webp", 0.9);
      });
      if (!blob) throw new Error("Gorsel hazirlanamadi");
      const ext = blob.type === "image/png" ? "png" : "webp";
      const chosenPack = $("stk-pack-select")?.value || "";
      const fd = new FormData();
      fd.append("file", blob, `sticker.${ext}`);
      fd.append("name", ($("stk-caption-input").value || "").trim());
      fd.append("pack_id", chosenPack);
      await api("/api/stickers", { method: "POST", body: fd });

      extra.stickerImg = null;
      $("stk-file-input").value = "";
      $("stk-caption-input").value = "";
      status.textContent = "";
      selectedPackFilter = chosenPack ? Number(chosenPack) : "all";
      switchStickerTab("list");
    } catch (err) {
      status.textContent = "Hata: " + err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // Sohbetteki cikartmaya tiklayinca kendi cikartmalarina / paketine ekleme sheet'i
  G.openStickerSaveSheet = async (stk) => {
    if (!stk || !stk.id) return;
    inspectSticker = stk;
    $("ss-img").src = stk.image_url || "";
    $("ss-name").textContent = stk.name || "";
    $("ss-new-pack-input").value = "";
    $("modal-sticker-save")?.classList.remove("hidden");

    await loadStickers();
    const existing = extra.stickers.find((x) => x.id === stk.id);
    fillPackSelect($("ss-pack-select"), existing?.pack_id || "");

    const stEl = $("ss-status");
    if (existing) {
      const pName = stickerPacks.find((p) => p.id === existing.pack_id)?.name;
      stEl.textContent = pName ? `Kayitli oldugu paket: ${pName}` : "Genel cikartmalarinda kayitli";
      stEl.classList.remove("hidden");
      $("ss-save-btn").textContent = "Paketi Guncelle";
      $("ss-remove-btn").classList.remove("hidden");
    } else {
      stEl.classList.add("hidden");
      $("ss-save-btn").textContent = "Cikartmalarima Ekle";
      $("ss-remove-btn").classList.add("hidden");
    }
  };

  on("ss-new-pack-btn", "click", async () => {
    const inp = $("ss-new-pack-input");
    const name = (inp.value || "").trim();
    if (!name) return inp.focus();
    try {
      const { pack } = await api("/api/sticker-packs", { method: "POST", body: { name } });
      inp.value = "";
      await loadStickers();
      fillPackSelect($("ss-pack-select"), pack.id);
    } catch (err) {
      alert(err.message);
    }
  });

  on("ss-save-btn", "click", async () => {
    if (!inspectSticker) return;
    const rawPack = $("ss-pack-select")?.value || "";
    const packId = rawPack ? Number(rawPack) : null;
    try {
      await api("/api/stickers/save", {
        method: "POST",
        body: { sticker_id: inspectSticker.id, pack_id: packId },
      });
      await loadStickers();
      closeModalEl($("modal-sticker-save"));
      if (typeof showToast === "function") showToast("Cikartmalarina kaydedildi");
    } catch (err) {
      alert("Kaydedilemedi: " + err.message);
    }
  });

  on("ss-remove-btn", "click", async () => {
    if (!inspectSticker) return;
    try {
      await api(`/api/stickers/${inspectSticker.id}`, { method: "DELETE" });
      await loadStickers();
      closeModalEl($("modal-sticker-save"));
      if (typeof showToast === "function") showToast("Cikartmalarindan kaldirildi");
    } catch (err) {
      alert(err.message);
    }
  });

  // ---------- PROFIL SIDEBAR & AYARLAR (VURGU RENGI) ----------
  const DEFAULT_ACCENT = "#3797F0";

  function applyGlobalAccent(hex) {
    const color = /^#[0-9a-fA-F]{6}$/.test(hex || "") ? hex : DEFAULT_ACCENT;
    const root = document.documentElement.style;
    root.setProperty("--blue", color);
    root.setProperty("--chat-accent", color);
    root.setProperty("--ring-active", `linear-gradient(135deg, ${color} 0%, #6366F1 60%, ${color} 100%)`);
    localStorage.setItem("dmgram_accent_color", color);

    const picker = $("settings-custom-color");
    if (picker) picker.value = color;
    $("settings-accent-grid")?.querySelectorAll(".accent-swatch").forEach((b) => {
      b.classList.toggle("active", b.dataset.color.toLowerCase() === color.toLowerCase());
    });
  }

  // Acilista kayitli vurgu rengini hemen uygula
  applyGlobalAccent(localStorage.getItem("dmgram_accent_color") || DEFAULT_ACCENT);

  function openProfileSidebar(startOnSettings = false) {
    if (!state.me) return;
    $("sb-avatar").innerHTML = G.avatarHTML(state.me);
    $("sb-name").textContent = state.me.display_name;
    $("sb-handle").textContent = "@" + state.me.username;
    $("sb-open-admin")?.classList.toggle("hidden", state.me.role !== "admin");

    const autoNoteChk = $("settings-auto-note");
    if (autoNoteChk) autoNoteChk.checked = extra.radioAutoNote;

    $("sb-view-menu").classList.toggle("hidden", startOnSettings);
    $("sb-view-settings").classList.toggle("hidden", !startOnSettings);
    $("profile-sidebar-backdrop").classList.remove("hidden");
    const sb = $("profile-sidebar");
    sb.classList.remove("hidden");
    requestAnimationFrame(() => sb.classList.add("open"));
  }

  function closeProfileSidebar() {
    const sb = $("profile-sidebar");
    if (!sb) return;
    sb.classList.remove("open");
    $("profile-sidebar-backdrop")?.classList.add("hidden");
    setTimeout(() => {
      if (!sb.classList.contains("open")) sb.classList.add("hidden");
    }, 220);
  }

  on("btn-profile-sidebar", "click", () => openProfileSidebar(false));
  on("profile-sidebar-backdrop", "click", closeProfileSidebar);
  on("btn-sb-close", "click", closeProfileSidebar);
  on("btn-sb-close-2", "click", closeProfileSidebar);

  on("sb-open-settings", "click", () => {
    $("sb-view-menu").classList.add("hidden");
    $("sb-view-settings").classList.remove("hidden");
  });
  on("btn-sb-back", "click", () => {
    $("sb-view-settings").classList.add("hidden");
    $("sb-view-menu").classList.remove("hidden");
  });

  on("sb-edit-profile", "click", () => { closeProfileSidebar(); $("btn-pp-edit")?.click(); });
  on("sb-close-friends", "click", () => { closeProfileSidebar(); $("btn-pp-cf")?.click(); });
  on("sb-open-admin", "click", () => { closeProfileSidebar(); $("btn-open-admin")?.click(); });
  on("sb-logout", "click", () => { closeProfileSidebar(); G.logout?.(); });

  $("settings-accent-grid")?.querySelectorAll(".accent-swatch").forEach((b) => {
    b.addEventListener("click", () => applyGlobalAccent(b.dataset.color));
  });
  on("settings-custom-color", "input", (e) => applyGlobalAccent(e.target.value));
  on("btn-reset-accent", "click", () => applyGlobalAccent(DEFAULT_ACCENT));

  on("settings-auto-note", "change", (e) => {
    extra.radioAutoNote = e.target.checked;
    localStorage.setItem("dmgram_radio_auto_note", extra.radioAutoNote ? "1" : "0");
    if ($("mp-share-note-toggle")) $("mp-share-note-toggle").checked = extra.radioAutoNote;
  });




  // ---------- ALT BAR: DM TUSU ----------
  on("nav-dm", "click", () => {
    showPanel("inbox");
    $("nav-inbox")?.classList.remove("active");
    $("nav-dm")?.classList.add("active");
    const scroller = document.querySelector(".inbox-scroll");
    const dmBlock = document.querySelector(".dm-block");
    if (scroller && dmBlock) {
      scroller.scrollTo({ top: Math.max(0, dmBlock.offsetTop - 6), behavior: "smooth" });
    }
  });

  // ---------- PROFIL GONDERILERI (MUZIK + ISTEGE BAGLI SOZLER + ONIZLEME) ----------
  let activePost = null;
  let postPreviewMode = false;
  let postPreviewObjUrl = null;
  let postDraftSong = null; // { track, start }
  let pvShowLyrics = false;

  function renderPostSongDraft() {
    const box = $("post-selected-song");
    const clr = $("btn-post-clear-song");
    const lyrWrap = $("post-lyrics-toggle-wrap");
    if (postDraftSong) {
      box.textContent = `♪ ${postDraftSong.track.title} — ${postDraftSong.track.artist} (${fmtSec(postDraftSong.start)})`;
      box.classList.remove("hidden");
      clr.classList.remove("hidden");
      lyrWrap.classList.remove("hidden");
    } else {
      box.classList.add("hidden");
      clr.classList.add("hidden");
      lyrWrap.classList.add("hidden");
      if ($("post-show-lyrics")) $("post-show-lyrics").checked = false;
    }
  }

  function resetPostCreator() {
    $("post-file-input").value = "";
    $("post-file-label").textContent = "Fotograf veya Video Sec (Orijinal Kalite)";
    $("post-caption-input").value = "";
    $("post-upload-status").textContent = "";
    $("post-preview-box")?.classList.add("hidden");
    $("post-preview-img")?.classList.add("hidden");
    $("post-preview-vid")?.classList.add("hidden");
    $("post-preview-vid")?.pause();
    postDraftSong = null;
    if ($("post-show-lyrics")) $("post-show-lyrics").checked = false;
    renderPostSongDraft();
  }

  on("btn-pp-new-post", "click", () => {
    resetPostCreator();
    $("modal-post-create")?.classList.remove("hidden");
  });

  on("btn-post-pick-song", "click", () => {
    G.openMusicPicker((track, start) => {
      postDraftSong = { track, start };
      renderPostSongDraft();
    }, "segment", "Gonderi Sarkisi Sec");
  });

  on("btn-post-clear-song", "click", () => {
    postDraftSong = null;
    renderPostSongDraft();
  });

  on("post-file-input", "change", (e) => {
    const f = e.target.files[0];
    if (!f) return;
    $("post-file-label").textContent = `${f.name} (${G.fmtBytes(f.size)})`;
    const url = URL.createObjectURL(f);
    $("post-preview-box").classList.remove("hidden");
    const isVid = (f.type || "").startsWith("video/");
    $("post-preview-img").classList.toggle("hidden", isVid);
    $("post-preview-vid").classList.toggle("hidden", !isVid);
    if (isVid) $("post-preview-vid").src = url;
    else $("post-preview-img").src = url;
  });

  on("btn-post-preview", "click", () => {
    const file = $("post-file-input").files[0];
    if (!file) return alert("Onizleme icin once bir fotograf veya video sec.");
    if (postPreviewObjUrl) { try { URL.revokeObjectURL(postPreviewObjUrl); } catch {} }
    postPreviewObjUrl = URL.createObjectURL(file);
    const isVid = (file.type || "").startsWith("video/");
    const fakePost = {
      id: -1,
      user_id: state.me.id,
      username: state.me.username,
      display_name: state.me.display_name,
      avatar_url: state.me.avatar_url || "",
      caption: $("post-caption-input").value.trim(),
      song: postDraftSong ? postDraftSong.track : null,
      song_start: postDraftSong ? postDraftSong.start : 0,
      show_lyrics: Boolean(postDraftSong && $("post-show-lyrics")?.checked),
      created_at: Math.floor(Date.now() / 1000),
      likes_count: 0,
      liked: false,
      media: {
        media_type: isVid ? "video" : "image",
        original_url: postPreviewObjUrl,
        filename: file.name || "gonderi",
      },
    };
    $("modal-post-create").classList.add("hidden");
    G.openPostViewer(fakePost, true);
  });

  async function publishCurrentPost() {
    const file = $("post-file-input").files[0];
    if (!file) return alert("Once bir fotograf veya video sec.");
    const btn = $("btn-post-submit");
    btn.disabled = true;
    try {
      const uploaded = await G.uploadFileChunked(file, (pct) => {
        $("post-upload-status").textContent = `Yukleniyor... %${pct}`;
      });
      await api("/api/posts", {
        method: "POST",
        body: {
          media_id: uploaded.media_id,
          caption: $("post-caption-input").value.trim(),
          song_id: postDraftSong ? postDraftSong.track.video_id : null,
          song_start: postDraftSong ? postDraftSong.start : 0,
          show_lyrics: Boolean(postDraftSong && $("post-show-lyrics")?.checked),
        },
      });
      closeModalEl($("modal-post-create"));
      G.openProfilePage(state.me.id, state.profileReturnTo);
    } catch (err) {
      $("post-upload-status").textContent = "Hata: " + err.message;
    } finally {
      btn.disabled = false;
    }
  }

  on("btn-post-submit", "click", publishCurrentPost);

  function renderPostLikeUI(post) {
    const btn = $("pv-like-btn");
    btn.textContent = post.liked ? "❤️" : "♡";
    btn.classList.toggle("liked", Boolean(post.liked));
    $("pv-likes-count").textContent = `${post.likes_count || 0} begeni`;
  }

  function syncPostLyricsVisibility() {
    const ov = $("pv-lyrics-overlay");
    const tgl = $("pv-lyrics-toggle");
    const hasSong = Boolean(activePost && activePost.song);
    ov?.classList.toggle("hidden", !(hasSong && pvShowLyrics));
    tgl?.classList.toggle("active", Boolean(pvShowLyrics));
  }

  G.openPostViewer = (post, isPreview = false) => {
    activePost = post;
    postPreviewMode = Boolean(isPreview);

    $("pv-avatar").innerHTML = G.avatarHTML(post);
    $("pv-name").textContent = post.display_name || post.username;
    $("pv-time").textContent = postPreviewMode ? "Paylasilmadan once onizleme" : G.fmtTime(post.created_at);
    $("pv-preview-badge")?.classList.toggle("hidden", !postPreviewMode);

    const canDel = !postPreviewMode && state.me && (post.user_id === state.me.id || state.me.role === "admin");
    $("pv-delete-btn").classList.toggle("hidden", !canDel);
    $("pv-social-row")?.classList.toggle("hidden", postPreviewMode);
    $("pv-preview-actions")?.classList.toggle("hidden", !postPreviewMode);

    const img = $("pv-img");
    const vid = $("pv-video");
    img.classList.add("hidden");
    vid.classList.add("hidden");
    vid.pause();
    if (post.media.media_type === "video") {
      vid.src = post.media.original_url;
      vid.muted = Boolean(post.song);
      vid.classList.remove("hidden");
      if (postPreviewMode) vid.play().catch(() => {});
    } else {
      img.src = post.media.original_url;
      img.classList.remove("hidden");
    }

    $("pv-download").href = `${post.media.original_url}?download=1`;
    $("pv-download").setAttribute("download", post.media.filename || "gonderi");
    renderPostLikeUI(post);

    const cap = $("pv-caption");
    if (post.caption) {
      cap.innerHTML = `<strong>${esc(post.username)}</strong> ${esc(post.caption)}`;
      cap.classList.remove("hidden");
    } else {
      cap.classList.add("hidden");
    }

    // Gonderi Muzigi & Istege Bagli Sozler
    const mbar = $("pv-music-bar");
    const lyrBtn = $("pv-lyrics-toggle");
    if (post.song) {
      mbar.classList.remove("hidden");
      $("pv-music-cover").src = post.song.thumbnail || "";
      $("pv-music-title").textContent = post.song.title;
      $("pv-music-artist").textContent = post.song.artist;
      $("pv-music-play").textContent = "⏸";

      const hasLyrics = Boolean(post.song.lyrics && post.song.lyrics.length);
      pvShowLyrics = Boolean(post.show_lyrics);
      lyrBtn.classList.toggle("hidden", !(hasLyrics || post.show_lyrics));
      syncPostLyricsVisibility();

      G.playTrackSegment(post.song, post.song_start || 0, $("pv-lyrics-overlay"), "segment");
    } else {
      mbar.classList.add("hidden");
      pvShowLyrics = false;
      syncPostLyricsVisibility();
    }

    $("modal-post-view").classList.remove("hidden");
  };

  on("pv-music-play", "click", () => {
    if (!activePost?.song) return;
    if (audioEl.paused) {
      audioEl.play().catch(() => {});
      $("pv-music-play").textContent = "⏸";
    } else {
      audioEl.pause();
      $("pv-music-play").textContent = "▶";
    }
  });

  on("pv-lyrics-toggle", "click", () => {
    pvShowLyrics = !pvShowLyrics;
    syncPostLyricsVisibility();
  });

  on("pv-back-edit", "click", () => closeModalEl($("modal-post-view")));
  on("pv-publish-now", "click", () => {
    postPreviewMode = false;
    closeModalEl($("modal-post-view"));
    $("modal-post-create").classList.remove("hidden");
    publishCurrentPost();
  });

  G.onModalClosed = (modalId) => {
    if (modalId === "modal-post-view" && postPreviewMode) {
      postPreviewMode = false;
      if (postPreviewObjUrl) { try { URL.revokeObjectURL(postPreviewObjUrl); } catch {} postPreviewObjUrl = null; }
      $("modal-post-create")?.classList.remove("hidden");
    }
  };

  on("pv-like-btn", "click", async () => {
    if (!activePost || postPreviewMode) return;
    try {
      const res = await api(`/api/posts/${activePost.id}/like`, { method: "POST" });
      activePost.liked = res.liked;
      activePost.likes_count = res.likes_count;
      renderPostLikeUI(activePost);
    } catch {}
  });

  on("pv-delete-btn", "click", async () => {
    if (!activePost || postPreviewMode || !confirm("Bu gonderi kalici olarak silinsin mi?")) return;
    try {
      await api(`/api/posts/${activePost.id}`, { method: "DELETE" });
      const uid = activePost.user_id;
      closeModalEl($("modal-post-view"));
      G.openProfilePage(uid, state.profileReturnTo);
    } catch (err) {
      alert(err.message);
    }
  });

  // ---------- TELEFON GERI TUSU YONETIMI (UYGULAMADAN DIREKT ATMA DUZELTMESI) ----------
  let backGuardArmed = false;
  let exitResetTimer = null;
  let toastTimer = null;

  function showToast(msg, ms = 2000) {
    const el = $("app-toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
  }

  function armBackGuard() {
    if (backGuardArmed) return;
    try {
      history.pushState({ dmgram: "guard" }, "");
      backGuardArmed = true;
    } catch {}
  }

  try {
    history.replaceState({ dmgram: "root" }, "");
    armBackGuard();
  } catch {}

  // Kullanici herhangi bir islem yaparsa cikis sayacini iptal edip korumayi yeniden kur
  document.addEventListener("click", () => {
    if (!backGuardArmed) {
      clearTimeout(exitResetTimer);
      armBackGuard();
    }
  }, true);

  function handleHardwareBack() {
    // 1) Aktif arama ekrani aciksa uygulamadan atma
    if ($("call-overlay") && !$("call-overlay").classList.contains("hidden")) {
      return true;
    }
    // 2) Profil yan menusu (Sidebar)
    if ($("profile-sidebar") && !$("profile-sidebar").classList.contains("hidden")) {
      if (!$("sb-view-settings").classList.contains("hidden")) {
        $("btn-sb-back")?.click();
      } else {
        closeProfileSidebar();
      }
      return true;
    }
    // 3) En ustteki modallar (Muzik secici her zaman ustte oldugu icin once kontrol edilir)
    const priorityModals = [
      "lightbox",
      "modal-music",
      "modal-viewers",
      "modal-jam-lyrics",
      "modal-call-picker",
      "modal-msg-actions",
      "modal-post-view",
      "modal-post-create",
      "modal-stickers",
    ];
    for (const id of priorityModals) {
      const m = $(id);
      if (m && !m.classList.contains("hidden")) {
        closeModalEl(m);
        return true;
      }
    }
    // 4) Hikaye izleyici
    if ($("story-viewer") && !$("story-viewer").classList.contains("hidden")) {
      G.closeStoryViewer?.(true);
      return true;
    }
    // 5) Diger acik herhangi bir modal
    const anyModal = [...document.querySelectorAll(".modal")].reverse().find((m) => !m.classList.contains("hidden"));
    if (anyModal) {
      closeModalEl(anyModal);
      return true;
    }
    // 6) Alt panellerden ana ekrana don
    if ($("profile-panel") && !$("profile-panel").classList.contains("hidden")) {
      $("btn-back-profile")?.click();
      return true;
    }
    if ($("music-panel") && !$("music-panel").classList.contains("hidden")) {
      $("btn-back-music")?.click();
      return true;
    }
    if ($("chat-panel") && !$("chat-panel").classList.contains("hidden")) {
      $("btn-back-inbox")?.click();
      return true;
    }
    // 7) Ana ekranda arama kutusu aciksa onu kapat
    if ($("inbox-search-wrap") && !$("inbox-search-wrap").classList.contains("hidden")) {
      $("btn-toggle-search")?.click();
      return true;
    }
    return false;
  }

  window.addEventListener("popstate", () => {
    backGuardArmed = false;
    if (handleHardwareBack()) {
      armBackGuard();
      return;
    }
    // Ana ekrandayken ilk geri tusunda uyar, 2.2 sn icinde ikinci kez basilirsa cik
    showToast("Cikmak icin tekrar geri tusuna bas", 2200);
    clearTimeout(exitResetTimer);
    exitResetTimer = setTimeout(() => armBackGuard(), 2200);
  });
})();
