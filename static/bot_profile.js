(() => {
  const G = window.DMGram;
  if (!G) return;
  const { state, $, on, esc, api, closeModalEl, avatarHTML } = G;

  const ACC_KEY = "dmgram_saved_accounts";

  // ---------- COKLU HESAP / PROFIL GECISI ----------
  function getSavedAccounts() {
    try { return JSON.parse(localStorage.getItem(ACC_KEY) || "[]"); }
    catch { return []; }
  }

  function saveAccounts(list) {
    localStorage.setItem(ACC_KEY, JSON.stringify(list.slice(0, 8)));
  }

  function upsertAccount(user, token) {
    if (!user || !token) return;
    const list = getSavedAccounts().filter((a) => a.id !== user.id);
    list.unshift({
      id: user.id,
      username: user.username,
      display_name: user.display_name,
      avatar_url: user.avatar_url || "",
      token,
    });
    saveAccounts(list);
  }

  function renderAccountsSwitcher() {
    const box = $("sb-accounts-list");
    if (!box || !state.me) return;
    upsertAccount(state.me, state.token);
    const list = getSavedAccounts();
    box.innerHTML = list.map((a) => {
      const active = a.id === state.me.id;
      return `
        <div class="sb-acc-row ${active ? "active" : ""}" data-acc-id="${a.id}">
          <div class="avatar xs-av">${avatarHTML(a)}</div>
          <div class="flex1 truncate">
            <div class="bold xs truncate">${esc(a.display_name)}</div>
            <div class="muted" style="font-size:11px;">@${esc(a.username)}</div>
          </div>
          ${active
            ? '<span class="accent-txt xs bold">Aktif</span>'
            : `<button class="icon-btn tiny acc-rm-btn" data-rm-id="${a.id}" type="button" title="Listeden Kaldir">✕</button>`}
        </div>`;
    }).join("");

    box.querySelectorAll(".sb-acc-row").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".acc-rm-btn")) return;
        const aid = Number(row.dataset.accId);
        if (aid === state.me?.id) return;
        const acc = getSavedAccounts().find((x) => x.id === aid);
        if (!acc || !acc.token) return;
        localStorage.setItem("dmgram_token", acc.token);
        location.reload();
      });
    });

    box.querySelectorAll(".acc-rm-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const rid = Number(btn.dataset.rmId);
        saveAccounts(getSavedAccounts().filter((x) => x.id !== rid));
        renderAccountsSwitcher();
      });
    });
  }

  // Sidebar her acildiginda kayitli profilleri tazele
  on("btn-profile-sidebar", "click", () => setTimeout(renderAccountsSwitcher, 10));

  on("btn-sb-add-account", "click", () => {
    $("btn-sb-close")?.click();
    $("add-acc-user").value = "";
    $("add-acc-pass").value = "";
    $("add-acc-error").textContent = "";
    $("modal-add-account")?.classList.remove("hidden");
  });

  on("add-account-form", "submit", async (e) => {
    e.preventDefault();
    $("add-acc-error").textContent = "";
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: $("add-acc-user").value.trim(),
          password: $("add-acc-pass").value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || "Giris basarisiz");
      if (state.me && state.token) upsertAccount(state.me, state.token);
      upsertAccount(data.user, data.token);
      localStorage.setItem("dmgram_token", data.token);
      location.reload();
    } catch (err) {
      $("add-acc-error").textContent = err.message;
    }
  });

  // ---------- BOTFATHER (@bot) KISAYOLU ----------
  on("sb-open-botfather", "click", async () => {
    $("btn-sb-close")?.click();
    try {
      const { users } = await api("/api/users");
      const bf = users.find((u) => (u.username || "").toLowerCase() === "bot");
      if (!bf) return alert("@bot bulunamadi, sunucuyu yeniden baslat.");
      G.openDMChat(bf);
    } catch (err) {
      alert(err.message);
    }
  });

  // ---------- COKLU PROFIL FOTO / VIDEO GALERISI ----------
  const gal = {
    userId: null,
    isMe: false,
    items: [],
    idx: 0,
  };

  function renderGallerySlide() {
    const item = gal.items[gal.idx];
    const img = $("ag-img");
    const vid = $("ag-video");
    vid.pause();
    img.classList.add("hidden");
    vid.classList.add("hidden");

    if (!item) {
      $("ag-counter").textContent = "0 / 0";
      $("ag-empty").classList.remove("hidden");
      $("ag-set-primary").classList.add("hidden");
      $("ag-delete").classList.add("hidden");
      return;
    }
    $("ag-empty").classList.add("hidden");
    $("ag-counter").textContent = `${gal.idx + 1} / ${gal.items.length}`;

    if (item.media_type === "video") {
      vid.src = item.url;
      vid.classList.remove("hidden");
      vid.play().catch(() => {});
    } else {
      img.src = item.url;
      img.classList.remove("hidden");
    }

    $("ag-prev").classList.toggle("hidden", gal.items.length <= 1);
    $("ag-next").classList.toggle("hidden", gal.items.length <= 1);
    $("ag-owner-bar").classList.toggle("hidden", !gal.isMe);
    $("ag-set-primary").classList.toggle("hidden", !(gal.isMe && item.id > 0 && !item.is_primary));
    $("ag-delete").classList.toggle("hidden", !(gal.isMe && item.id > 0));
  }

  async function openAvatarGallery(userId) {
    gal.userId = userId;
    gal.isMe = Boolean(state.me && state.me.id === userId);
    const { avatars } = await api(`/api/users/${userId}/avatars`);
    gal.items = avatars || [];
    gal.idx = 0;
    renderGallerySlide();
    $("modal-avatar-gallery")?.classList.remove("hidden");
  }

  G.onProfileOpened = async (user) => {
    if (state.me && state.token) upsertAccount(state.me, state.token);
    const btn = $("btn-pp-avatars");
    if (!btn) return;
    try {
      const { avatars } = await api(`/api/users/${user.id}/avatars`);
      const count = (avatars || []).length;
      btn.textContent = count > 1 ? `Profil Galerisi (${count})` : "Profil Galerisi";
      btn.classList.toggle("hidden", count === 0 && user.id !== state.me?.id);
      btn.onclick = () => openAvatarGallery(user.id);
    } catch {
      btn.classList.add("hidden");
    }
  };

  on("ag-prev", "click", () => {
    if (!gal.items.length) return;
    gal.idx = (gal.idx - 1 + gal.items.length) % gal.items.length;
    renderGallerySlide();
  });

  on("ag-next", "click", () => {
    if (!gal.items.length) return;
    gal.idx = (gal.idx + 1) % gal.items.length;
    renderGallerySlide();
  });

  on("ag-set-primary", "click", async () => {
    const item = gal.items[gal.idx];
    if (!item || !item.id) return;
    const { user, avatars } = await api(`/api/profile/avatars/${item.id}/primary`, { method: "POST" });
    state.me = user;
    gal.items = avatars || [];
    upsertAccount(user, state.token);
    G.syncMyAvatars?.();
    $("pp-avatar").innerHTML = avatarHTML(user);
    renderGallerySlide();
  });

  on("ag-delete", "click", async () => {
    const item = gal.items[gal.idx];
    if (!item || !item.id || !confirm("Bu profil medyasi silinsin mi?")) return;
    const { user, avatars } = await api(`/api/profile/avatars/${item.id}`, { method: "DELETE" });
    state.me = user;
    gal.items = avatars || [];
    gal.idx = Math.min(gal.idx, Math.max(0, gal.items.length - 1));
    upsertAccount(user, state.token);
    G.syncMyAvatars?.();
    $("pp-avatar").innerHTML = avatarHTML(user);
    renderGallerySlide();
  });

  async function handleGalleryUpload(e) {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    $("ag-counter").textContent = "Yukleniyor...";
    const fd = new FormData();
    fd.append("file", f);
    try {
      const { user, avatars } = await api("/api/profile/avatar", { method: "POST", body: fd });
      state.me = user;
      gal.items = avatars || [];
      gal.idx = 0;
      upsertAccount(user, state.token);
      G.syncMyAvatars?.();
      $("pp-avatar").innerHTML = avatarHTML(user);
      renderGallerySlide();
    } catch (err) {
      renderGallerySlide();
      alert("Yuklenemedi: " + err.message);
    }
  }
  on("ag-add-input", "change", handleGalleryUpload);
  on("ag-add-video-input", "change", handleGalleryUpload);
})();
