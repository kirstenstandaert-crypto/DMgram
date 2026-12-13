(() => {
  const G = window.DMGram;
  if (!G) return;
  const { state, $, on, api, stopAudio, fmtSec, avatarHTML, sendWS } = G;

  const call = {
    phase: "idle", // idle | outgoing | incoming | connecting | active
    mode: "audio", // audio | video
    peer: null,
    pc: null,
    localStream: null,
    remoteStream: null,
    pendingOffer: null,
    pendingIce: [],
    remoteDescSet: false,
    muted: false,
    camOff: false,
    remoteCamOff: false,
    facingMode: "user",
    swapped: false, // false: karsi buyuk / ben kucuk; true: ben buyuk / karsi kucuk
    flipping: false,
    timerInterval: null,
    elapsedSec: 0,
    timeoutId: null,
    toneCtx: null,
    toneInterval: null,
    iceServers: [
      { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun.cloudflare.com:3478"] },
    ],
  };

  // ---------- SOHBET BUTONU (JAM YANINDA TEK ARAMA BUTONU) ----------
  G.onChatChanged = (chat) => {
    const isDM = Boolean(chat && chat.kind === "dm");
    $("btn-call-menu")?.classList.toggle("hidden", !isDM);
  };

  on("btn-call-menu", "click", () => {
    if (!state.activeChat || state.activeChat.kind !== "dm") return;
    $("modal-call-picker")?.classList.remove("hidden");
  });

  // ---------- ZIL VE CALDIRMA TONU ----------
  function stopTone() {
    clearInterval(call.toneInterval);
    call.toneInterval = null;
    if (call.toneCtx) {
      try { call.toneCtx.close(); } catch {}
      call.toneCtx = null;
    }
  }

  function startTone(kind) {
    stopTone();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      call.toneCtx = ctx;
      const playBurst = () => {
        if (!call.toneCtx || ctx.state === "closed") return;
        const now = ctx.currentTime;
        const freqs = kind === "incoming" ? [587.33, 880] : [425];
        freqs.forEach((f, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(f, now);
          const start = now + (kind === "incoming" ? idx * 0.18 : 0);
          const dur = kind === "incoming" ? 0.16 : 0.7;
          gain.gain.setValueAtTime(0.0001, start);
          gain.gain.exponentialRampToValueAtTime(0.07, start + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start);
          osc.stop(start + dur + 0.02);
        });
      };
      playBurst();
      call.toneInterval = setInterval(playBurst, kind === "incoming" ? 1800 : 2800);
    } catch {}
  }

  // ---------- UI & PIP SWAP YERLESIMI ----------
  function setStatus(txt) {
    if ($("call-status-text")) $("call-status-text").textContent = txt;
  }

  function syncOverlayUI() {
    const ov = $("call-overlay");
    if (!ov) return;
    if (call.phase === "idle") {
      ov.classList.add("hidden");
      return;
    }
    ov.classList.remove("hidden");
    $("call-type-pill").textContent = call.mode === "video" ? "Goruntulu Arama" : "Sesli Arama";
    $("call-peer-name").textContent = call.peer?.display_name || "Kullanici";
    $("call-avatar").innerHTML = avatarHTML(call.peer);
    $("call-bg-blur").style.backgroundImage = call.peer?.avatar_url ? `url("${call.peer.avatar_url}")` : "";

    const isRinging = call.phase === "outgoing" || call.phase === "incoming";
    $("call-pulse").classList.toggle("ringing", isRinging);
    $("call-incoming-actions").classList.toggle("hidden", call.phase !== "incoming");
    $("call-active-actions").classList.toggle("hidden", call.phase === "incoming");

    const isVideo = call.mode === "video";
    $("wrap-call-cam").classList.toggle("hidden", !isVideo);
    $("wrap-call-flip").classList.toggle("hidden", !isVideo);

    const localVid = $("call-local-video");
    const remoteVid = $("call-remote-video");
    const hasLocal = isVideo && Boolean(call.localStream) && !call.camOff;
    const hasRemote = isVideo && call.phase === "active" && !call.remoteCamOff;

    localVid.className = "hidden";
    remoteVid.className = "hidden";

    let mainHasVideo = false;
    if (isVideo) {
      if (hasRemote && hasLocal) {
        // Iki tarafin da kamerasi acik -> WhatsApp gibi tiklayinca yer degistirir
        localVid.className = (call.swapped ? "call-main-video" : "call-pip-video") + (call.facingMode === "user" ? " call-mirror" : "");
        remoteVid.className = call.swapped ? "call-pip-video" : "call-main-video";
        mainHasVideo = true;
      } else if (hasRemote) {
        remoteVid.className = "call-main-video";
        mainHasVideo = true;
      } else if (hasLocal) {
        // Ararken veya karsi kamera kapaliyken kendi goruntun tam ekran gorunur
        localVid.className = "call-main-video" + (call.facingMode === "user" ? " call-mirror" : "");
        mainHasVideo = true;
      }
    }

    $("call-avatar-stage").classList.toggle("hidden", mainHasVideo);
    $("btn-call-mute").classList.toggle("off", call.muted);
    $("lbl-call-mute").textContent = call.muted ? "Mik Kapali" : "Sessiz";
    $("btn-call-cam").classList.toggle("off", call.camOff);
    $("lbl-call-cam").textContent = call.camOff ? "Kam Kapali" : "Kamera";
  }

  // Kucuk pencereye (PiP) basinca kendi goruntunu buyut / geri kucult
  function handleVideoTap(isLocalEl) {
    if (call.mode !== "video" || call.phase !== "active" || call.camOff || call.remoteCamOff) return;
    const clickedIsPip = (isLocalEl && !call.swapped) || (!isLocalEl && call.swapped);
    if (clickedIsPip) {
      call.swapped = !call.swapped;
      syncOverlayUI();
    }
  }
  on("call-local-video", "click", () => handleVideoTap(true));
  on("call-remote-video", "click", () => handleVideoTap(false));

  function startCallTimer() {
    clearInterval(call.timerInterval);
    call.elapsedSec = 0;
    setStatus("00:00");
    call.timerInterval = setInterval(() => {
      call.elapsedSec++;
      setStatus(fmtSec(call.elapsedSec));
    }, 1000);
  }

  // ---------- WEBRTC & GENIS ACI KAMERA ----------
  async function loadIceServers() {
    try {
      const cfg = await api("/api/rtc/config");
      if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) {
        call.iceServers = cfg.iceServers;
      }
    } catch {}
  }

  async function acquireMedia(mode) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Kamera ve mikrofon icin siteyi HTTPS uzerinden acmalisin.");
    }
    const audioCfg = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (mode !== "video") {
      return await navigator.mediaDevices.getUserMedia({ audio: audioCfg, video: false });
    }
    // Zorunlu portre kirpmasi olmadan kameranin dogal genis acisini alir
    return await navigator.mediaDevices.getUserMedia({
      audio: audioCfg,
      video: { facingMode: call.facingMode },
    });
  }

  function createPeerConnection(targetUid) {
    const pc = new RTCPeerConnection({ iceServers: call.iceServers });
    call.remoteStream = new MediaStream();
    call.remoteDescSet = false;

    if (call.localStream) {
      call.localStream.getTracks().forEach((tr) => pc.addTrack(tr, call.localStream));
    }

    pc.ontrack = (ev) => {
      const stream = (ev.streams && ev.streams[0]) || call.remoteStream;
      if (!ev.streams || !ev.streams[0]) call.remoteStream.addTrack(ev.track);
      if (call.mode === "video") {
        $("call-remote-video").srcObject = stream;
        $("call-remote-video").play().catch(() => {});
      } else {
        $("call-remote-audio").srcObject = stream;
        $("call-remote-audio").play().catch(() => {});
      }
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        sendWS({ type: "call_ice", to_user_id: targetUid, candidate: ev.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === "connected") {
        stopTone();
        clearTimeout(call.timeoutId);
        if (call.phase !== "active") {
          call.phase = "active";
          call.swapped = false;
          startCallTimer();
          syncOverlayUI();
        }
      } else if (st === "disconnected") {
        setStatus("Yeniden baglaniliyor...");
      } else if (st === "failed") {
        endCall(false, "Baglanti kurulamadi");
      }
    };

    call.pc = pc;
    return pc;
  }

  async function flushPendingIce() {
    if (!call.pc || !call.remoteDescSet) return;
    while (call.pendingIce.length) {
      const cand = call.pendingIce.shift();
      try { await call.pc.addIceCandidate(new RTCIceCandidate(cand)); } catch {}
    }
  }

  function cleanupCall() {
    stopTone();
    clearInterval(call.timerInterval);
    clearTimeout(call.timeoutId);
    call.timerInterval = null;
    call.timeoutId = null;

    if (call.pc) {
      try { call.pc.ontrack = null; call.pc.onicecandidate = null; call.pc.onconnectionstatechange = null; call.pc.close(); } catch {}
      call.pc = null;
    }
    if (call.localStream) {
      call.localStream.getTracks().forEach((t) => t.stop());
      call.localStream = null;
    }
    $("call-remote-video").srcObject = null;
    $("call-local-video").srcObject = null;
    $("call-remote-audio").srcObject = null;

    call.phase = "idle";
    call.peer = null;
    call.pendingOffer = null;
    call.pendingIce = [];
    call.remoteDescSet = false;
    call.muted = false;
    call.camOff = false;
    call.remoteCamOff = false;
    call.facingMode = "user";
    call.swapped = false;
    call.flipping = false;
    syncOverlayUI();
  }

  function endCall(notifyPeer = true, reason = "") {
    const targetId = call.peer?.id;
    if (notifyPeer && targetId) {
      sendWS({ type: "call_hangup", to_user_id: targetId });
    }
    if (reason && call.phase !== "idle") {
      stopTone();
      clearInterval(call.timerInterval);
      setStatus(reason);
      setTimeout(cleanupCall, 1200);
    } else {
      cleanupCall();
    }
  }

  // ---------- ARAMA BASLAT & YANITLA ----------
  async function startOutgoingCall(mode) {
    if (call.phase !== "idle") return;
    if (!state.activeChat || state.activeChat.kind !== "dm") return;
    stopAudio();

    call.mode = mode;
    call.peer = state.activeChat.peer;
    call.phase = "outgoing";
    call.muted = false;
    call.camOff = false;
    call.remoteCamOff = false;
    call.swapped = false;
    call.pendingIce = [];
    setStatus("Araniyor...");
    syncOverlayUI();

    try {
      await loadIceServers();
      call.localStream = await acquireMedia(mode);
      if (mode === "video") {
        $("call-local-video").srcObject = call.localStream;
        $("call-local-video").play().catch(() => {});
      }
      syncOverlayUI();

      const pc = createPeerConnection(call.peer.id);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const sent = sendWS({
        type: "call_offer",
        to_user_id: call.peer.id,
        mode,
        sdp: pc.localDescription,
      });
      if (!sent) throw new Error("Sunucu baglantisi hazir degil, tekrar dene.");

      startTone("outgoing");
      call.timeoutId = setTimeout(() => {
        if (call.phase === "outgoing") endCall(true, "Cevap yok");
      }, 40000);
    } catch (err) {
      alert(err.message || "Arama baslatilamadi");
      cleanupCall();
    }
  }

  G.startCall = (mode) => startOutgoingCall(mode === "video" ? "video" : "audio");

  async function acceptIncomingCall() {
    if (call.phase !== "incoming" || !call.pendingOffer || !call.peer) return;
    stopTone();
    stopAudio();
    call.phase = "connecting";
    call.swapped = false;
    setStatus("Baglaniyor...");
    syncOverlayUI();

    try {
      await loadIceServers();
      call.localStream = await acquireMedia(call.mode);
      if (call.mode === "video") {
        $("call-local-video").srcObject = call.localStream;
        $("call-local-video").play().catch(() => {});
      }
      syncOverlayUI();

      const pc = createPeerConnection(call.peer.id);
      await pc.setRemoteDescription(new RTCSessionDescription(call.pendingOffer));
      call.remoteDescSet = true;
      await flushPendingIce();

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      sendWS({ type: "call_answer", to_user_id: call.peer.id, sdp: pc.localDescription });
    } catch (err) {
      alert(err.message || "Arama kabul edilemedi");
      endCall(true);
    }
  }

  // ---------- WEBSOCKET SINYAL ISLEYICI ----------
  G.onCallSignal = async (msg) => {
    const t = msg.type;
    if (t === "call_offer") {
      if (call.phase !== "idle") {
        sendWS({ type: "call_busy", to_user_id: msg.from_user_id });
        return;
      }
      call.phase = "incoming";
      call.mode = msg.mode === "video" ? "video" : "audio";
      call.peer = msg.caller || { id: msg.from_user_id, display_name: "Kullanici", avatar_url: "" };
      call.pendingOffer = msg.sdp;
      call.pendingIce = [];
      call.remoteDescSet = false;
      call.remoteCamOff = false;
      call.swapped = false;
      setStatus(call.mode === "video" ? "Gelen goruntulu arama..." : "Gelen sesli arama...");
      syncOverlayUI();
      sendWS({ type: "call_ringing", to_user_id: msg.from_user_id });
      startTone("incoming");
    } else if (t === "call_ringing") {
      if (call.phase === "outgoing" && call.peer?.id === msg.from_user_id) setStatus("Caliyor...");
    } else if (t === "call_answer") {
      if (call.pc && call.peer?.id === msg.from_user_id) {
        stopTone();
        clearTimeout(call.timeoutId);
        call.phase = "connecting";
        setStatus("Baglaniyor...");
        try {
          await call.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          call.remoteDescSet = true;
          await flushPendingIce();
        } catch {
          endCall(true, "Baglanti hatasi");
        }
      }
    } else if (t === "call_ice") {
      if (!call.peer || call.peer.id !== msg.from_user_id || !msg.candidate) return;
      if (call.pc && call.remoteDescSet) {
        try { await call.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
      } else {
        call.pendingIce.push(msg.candidate);
      }
    } else if (t === "call_offline") {
      if (call.phase === "outgoing") endCall(false, "Kullanici cevrimdisi");
    } else if (t === "call_busy") {
      if (call.phase === "outgoing") endCall(false, "Kullanici baska aramada");
    } else if (t === "call_reject") {
      if (call.peer?.id === msg.from_user_id) endCall(false, "Arama reddedildi");
    } else if (t === "call_hangup") {
      if (call.peer?.id === msg.from_user_id) endCall(false, "Arama sonlandi");
    } else if (t === "call_media_state") {
      if (call.peer?.id === msg.from_user_id) {
        call.remoteCamOff = Boolean(msg.cam_off);
        syncOverlayUI();
      }
    }
  };

  // ---------- KONTROL BUTONLARI & ANDROID UYUMLU KAMERA CEVIRME ----------
  on("btn-call-voice", "click", () => { G.closeModalEl($("modal-call-picker")); startOutgoingCall("audio"); });
  on("btn-call-video", "click", () => { G.closeModalEl($("modal-call-picker")); startOutgoingCall("video"); });
  on("btn-call-accept", "click", acceptIncomingCall);
  on("btn-call-reject", "click", () => {
    if (call.peer) sendWS({ type: "call_reject", to_user_id: call.peer.id });
    cleanupCall();
  });
  on("btn-call-hangup", "click", () => endCall(true));

  on("btn-call-mute", "click", () => {
    if (!call.localStream) return;
    call.muted = !call.muted;
    call.localStream.getAudioTracks().forEach((tr) => { tr.enabled = !call.muted; });
    syncOverlayUI();
  });

  on("btn-call-cam", "click", () => {
    if (!call.localStream || call.mode !== "video") return;
    call.camOff = !call.camOff;
    call.localStream.getVideoTracks().forEach((tr) => { tr.enabled = !call.camOff; });
    if (call.peer) sendWS({ type: "call_media_state", to_user_id: call.peer.id, cam_off: call.camOff });
    syncOverlayUI();
  });

  on("btn-call-flip", "click", async () => {
    if (!call.localStream || call.mode !== "video" || call.flipping) return;
    call.flipping = true;
    const prevFacing = call.facingMode;
    const nextFacing = prevFacing === "user" ? "environment" : "user";
    const oldVideoTracks = call.localStream.getVideoTracks();
    const oldDeviceId = oldVideoTracks[0]?.getSettings?.()?.deviceId || "";

    try {
      // Android cihazlarda ikinci kamerayi acmadan once mevcut kamerayi kapatmak zorunludur
      oldVideoTracks.forEach((tr) => {
        call.localStream.removeTrack(tr);
        tr.stop();
      });

      let newStream = null;
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { exact: nextFacing } },
          audio: false,
        });
      } catch {
        // Bazi cihazlarda exact facingMode yerine deviceId ile gecis gerekir
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cams = devices.filter((d) => d.kind === "videoinput");
        const other = cams.find((d) => d.deviceId && d.deviceId !== oldDeviceId);
        if (other) {
          newStream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: other.deviceId } },
            audio: false,
          });
        } else {
          newStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: nextFacing },
            audio: false,
          });
        }
      }

      const newTrack = newStream?.getVideoTracks?.()[0];
      if (!newTrack) throw new Error("Kamera acilamadi");

      newTrack.enabled = !call.camOff;
      call.localStream.addTrack(newTrack);
      call.facingMode = nextFacing;

      if (call.pc) {
        const sender = call.pc.getSenders().find((s) => s.track?.kind === "video" || s.track === null);
        if (sender) await sender.replaceTrack(newTrack);
      }

      const localVid = $("call-local-video");
      localVid.srcObject = null;
      localVid.srcObject = call.localStream;
      localVid.play().catch(() => {});
      syncOverlayUI();
    } catch (err) {
      // Gecis basarisiz olursa eski kamerayi geri ac
      try {
        const fallback = await navigator.mediaDevices.getUserMedia({ video: { facingMode: prevFacing }, audio: false });
        const fbTrack = fallback.getVideoTracks()[0];
        if (fbTrack) {
          fbTrack.enabled = !call.camOff;
          call.localStream.addTrack(fbTrack);
          const sender = call.pc?.getSenders().find((s) => s.track?.kind === "video" || s.track === null);
          if (sender) await sender.replaceTrack(fbTrack);
          $("call-local-video").srcObject = call.localStream;
          $("call-local-video").play().catch(() => {});
        }
      } catch {}
      alert("Kamera cevirilemedi: " + (err?.message || "Cihaz ikinci kameraya izin vermedi"));
    } finally {
      call.flipping = false;
    }
  });

  window.addEventListener("beforeunload", () => {
    if (call.phase !== "idle" && call.peer) {
      sendWS({ type: "call_hangup", to_user_id: call.peer.id });
    }
  });
})();
