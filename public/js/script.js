/* ============================================================
   Instadrop - script.js
   Standalone application logic.
   ============================================================ */

/* Network helper: always delegate to live window.fetch (wrapped by turnstile.js). */
const fetchLike = (...args) => window.fetch(...args);

/* ---------- single API (your Cloudflare Worker) ----------
   Handles: reels, posts, carousels, stories, highlights, profile pics.
   GET https://instadrop.rishu-rishad2019.workers.dev/?url=<instagram url>
   JSON shapes:
     - post/reel/story: { p:true, image:[urls], video:[{video,cover}], caption, username,
                          taken_at, like_count, comment_count, view_count, play_count, ... }
     - profile (dp):    { p:true, type:"dp", image:[hdUrl], username, full_name, bio,
                          bio_links, follower_count, following_count, post_count,
                          is_private, is_verified, profile_pic_url, profile_pic_url_hd }
     - highlight:       { p:true, type:"highlight", username, highlight_title,
                          highlight_cover, count, items:[{image, video, caption, ...}] }
     - errors:          HTTP 404 with { error: "message" }   */
const WORKER_ORIGIN = "https://instadrop.rishu-rishad2019.workers.dev";
const MY_API = WORKER_ORIGIN + "/?url=";

function isWorkerUrl(u) {
  return typeof u === "string" && u.indexOf(WORKER_ORIGIN) === 0;
}

function cleanUrl(u) { return String(u || "").replace(/\\\//g, "/").replace(/&amp;/g, "&"); }

function ensureTurnstileScript() {
  if (typeof window.__idRunTurnstileChallenge === "function") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/js/turnstile.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load verification script."));
    (document.head || document.documentElement).appendChild(s);
  });
}

function withApiTimeout(promise, ms, msg) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let elapsed = 0;
    const step = 1000;
    const timer = setInterval(() => {
      if (settled) { clearInterval(timer); return; }
      if (window.__idTurnstileModalOpen) return; // pause timeout while user completes Cloudflare verification
      elapsed += step;
      if (elapsed >= ms) {
        settled = true;
        clearInterval(timer);
        reject(new Error(msg || "The download service timed out."));
      }
    }, step);
    promise.then(
      (v) => { if (!settled) { settled = true; clearInterval(timer); resolve(v); } },
      (e) => { if (!settled) { settled = true; clearInterval(timer); reject(e); } }
    );
  });
}

async function myApi(url, _retried) {
  let res;
  try {
    res = await withApiTimeout(fetchLike(MY_API + encodeURIComponent(url)), 60000, "The download service timed out.");
  } catch (e) {
    throw new Error(e && e.message ? e.message : "The download service is unreachable.");
  }
  let j = null;
  try { j = await res.json(); } catch (e) {}
  if (j && typeof j === "object" && j.error === "verification_required") {
    if (!_retried && !res.__idTurnstileRetried) {
      await ensureTurnstileScript();
      if (typeof window.__idRunTurnstileChallenge === "function") {
        await window.__idRunTurnstileChallenge(j, MY_API);
        return myApi(url, true);
      }
    }
    throw new Error("Verification could not be completed. Please try again.");
  }
  if (j && typeof j === "object" && j.error) throw new Error(j.error);
  if (!res.ok) throw new Error("The download service returned HTTP " + res.status + ".");
  if (!j || typeof j !== "object") throw new Error("The download service returned an empty response.");
  return j;
}

/* Convert any API response into a uniform item list:
   [{ kind:"image", thumb, url }, { kind:"video", thumb, url }]
   Each video's cover/poster is kept in `thumb` AND added as its own image
   item (so a reel's cover shows up in the media list too), unless an image
   with the same URL is already present. */
function normalizeApi(j) {
  const items = [];
  const seen = new Set();
  const add = (image, video) => {
    const imgs = Array.isArray(image) ? image : [];
    for (const u of imgs) {
      const cu = cleanUrl(u);
      if (/^https?:\/\//.test(cu) && !seen.has(cu)) { seen.add(cu); items.push({ kind: "image", thumb: cu, url: cu }); }
    }
    const vids = Array.isArray(video) ? video : [];
    for (const v of vids) {
      if (!v || typeof v !== "object" || !v.video) continue;
      const vu = cleanUrl(v.video);
      if (!/^https?:\/\//.test(vu) || seen.has(vu)) continue;
      seen.add(vu);
      const cover = v.cover ? cleanUrl(v.cover) : null;
      items.push({ kind: "video", thumb: cover, url: vu });
      if (cover && /^https?:\/\//.test(cover) && !seen.has(cover)) {
        seen.add(cover);
        items.push({ kind: "image", thumb: cover, url: cover, isCover: true });
      }
    }
  };
  if (j.type === "highlight" && Array.isArray(j.items)) {
    for (const it of j.items) add(it.image, it.video);
  } else {
    add(j.image, j.video);
  }
  return items;
}

async function fetchMedia(url) {
  const code = extractShortcode(url);
  if (!code) throw new Error("That doesn't look like an Instagram reel/post link.");
  const cleanUrl_ = "https://www.instagram.com/reel/" + code + "/";
  const j = await myApi(cleanUrl_);
  const items = normalizeApi(j);
  if (!items.length) throw new Error("No downloadable media was found in that post — it may be private or deleted.");
  return {
    code,
    items,
    meta: {
      caption: j.caption,
      username: j.username,
      likeCount: j.like_count,
      commentCount: j.comment_count,
      playCount: j.play_count,
    },
  };
}

async function fetchStoryHighlight(url) {
  const j = await myApi(url);
  const items = normalizeApi(j);
  if (!items.length) throw new Error("No downloadable media was found there — it may be private or expired.");
  return {
    items,
    meta: {
      type: j.type,
      title: j.highlight_title,
      count: j.count,
      caption: j.caption,
      username: j.username,
    },
  };
}

async function fetchProfile(username) {
  const j = await myApi("https://www.instagram.com/" + encodeURIComponent(username) + "/");
  if (j.type !== "dp" && !j.profile_pic_url_hd && !j.profile_pic_url) {
    throw new Error("Couldn't find a profile picture for @" + username + ".");
  }
  return j;
}

const FFMPEG_CORE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js";
const FFMPEG_WASM = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm";

const urlInput = document.getElementById("urlInput");
const downloadBtn = document.getElementById("downloadBtn");
const spinnerCtn = document.getElementById("spinnerCtn");
const spinnerText = document.getElementById("spinnerText");
const errorEl = document.getElementById("errorEl");
const resultCtn = document.getElementById("result");
const histRow = document.getElementById("histRow");

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function withTimeout(promise, ms, msg) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(msg || "Request timed out.")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/* ---------------- themes ---------------- */

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
function currentThemeChoice() {
  let cur = null;
  try { cur = localStorage.getItem("instadrop_theme"); } catch (e) {}
  return (cur === "light" || cur === "dark" || cur === "system") ? cur : "light";
}
function systemPrefersDark() {
  return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
}
function applyChoice(choice) {
  if (choice === "system") applyTheme(systemPrefersDark());
  else applyTheme(choice === "dark");
}
function initThemes() {
  applyChoice(currentThemeChoice());
  const items = document.querySelectorAll(".theme-dd .dd-item, .side-theme-item");
  const syncActive = () => {
    const c = currentThemeChoice();
    for (const it of items) it.classList.toggle("dd-active", it.dataset.themeChoice === c);
  };
  for (const it of items) {
    it.addEventListener("click", () => {
      const c = it.dataset.themeChoice;
      try { localStorage.setItem("instadrop_theme", c); } catch (e) {}
      applyChoice(c);
      syncActive();
      const btn = document.querySelector(".theme-dd .dd-btn");
      if (btn) btn.blur();
    });
  }
  syncActive();
  const mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
  if (mq && mq.addEventListener) {
    mq.addEventListener("change", (e) => { if (currentThemeChoice() === "system") applyTheme(e.matches); });
  }
}
initThemes();

/* ---------------- internationalization (i18n) ---------------- */
const I18N_DICT = {
  en: {
    nav_downloader: "Downloader",
    nav_features: "Features",
    nav_how: "How it works",
    nav_faq: "FAQ",
    nav_cta: "Start downloading",
    hero_badge: "100% free · Ad-free · No login · No limits",
    tab_photo: "Photo",
    tab_video: "Video",
    tab_reels: "Reels",
    tab_story: "Story",
    tab_highlights: "Highlights",
    tab_audio: "Audio",
    tab_dp: "DP",
    card_title: "Paste your link below",
    paste_btn: "Paste",
    download_btn: "Download",
    hero_sub: "Reels, posts, carousels, profile pictures, stories and highlights — streamed straight to your device at full quality. Completely free and ad-free: nothing is stored, ever.",
    hint: "Works with reels, posts, carousels, profile pages, and both stories and highlights — with or without the username segment (e.g. instagram.com/name/p/…). Paste any Instagram link or a bare @username.",
    install_app: "Install the app",
    sec_features_label: "Features",
    sec_features_title: "Built for speed, clarity and complete privacy",
    sec_how_label: "Simple workflow",
    sec_how_title: "Three steps. Zero clutter.",
    sec_faq_label: "Got questions?",
    sec_faq_title: "Frequently Asked Questions",
    ph_text: "https://www.instagram.com/example/... or @username",
  },
  es: {
    nav_downloader: "Descargador",
    nav_features: "Características",
    nav_how: "Cómo funciona",
    nav_faq: "Preguntas",
    nav_cta: "Empezar a descargar",
    hero_badge: "100% gratis · Sin anuncios · Sin registro · Sin límites",
    tab_photo: "Foto",
    tab_video: "Vídeo",
    tab_reels: "Reels",
    tab_story: "Historia",
    tab_highlights: "Destacadas",
    tab_audio: "Audio",
    tab_dp: "Perfil (DP)",
    card_title: "Pega tu enlace abajo",
    paste_btn: "Pegar",
    download_btn: "Descargar",
    hero_sub: "Reels, publicaciones, carruseles, fotos de perfil, historias y destacadas — descargados en alta calidad. Totalmente gratis y sin anuncios: no se guarda nada, jamás.",
    hint: "Funciona con reels, publicaciones, carruseles, perfiles, historias y destacadas. Pega cualquier enlace de Instagram o un @usuario.",
    install_app: "Instalar aplicación",
    sec_features_label: "Características",
    sec_features_title: "Diseñado para rapidez, claridad y total privacidad",
    sec_how_label: "Flujo simple",
    sec_how_title: "Tres pasos. Cero complicaciones.",
    sec_faq_label: "¿Preguntas?",
    sec_faq_title: "Preguntas Frecuentes",
    ph_text: "https://www.instagram.com/ejemplo/... o @usuario",
  },
  pt: {
    nav_downloader: "Baixar",
    nav_features: "Recursos",
    nav_how: "Como funciona",
    nav_faq: "Perguntas",
    nav_cta: "Começar a baixar",
    hero_badge: "100% grátis · Sem anúncios · Sem login · Sem limites",
    tab_photo: "Foto",
    tab_video: "Vídeo",
    tab_reels: "Reels",
    tab_story: "Story",
    tab_highlights: "Destaques",
    tab_audio: "Áudio",
    tab_dp: "Perfil (DP)",
    card_title: "Cole seu link abaixo",
    paste_btn: "Colar",
    download_btn: "Baixar",
    hero_sub: "Reels, posts, carrosséis, fotos de perfil, stories e destaques — direto para o seu aparelho em qualidade máxima. 100% grátis e sem anúncios.",
    hint: "Funciona com reels, posts, carrosséis, perfis, stories e destaques. Cole qualquer link do Instagram ou um @usuário.",
    install_app: "Instalar aplicativo",
    sec_features_label: "Recursos",
    sec_features_title: "Feito para velocidade, clareza e total privacidade",
    sec_how_label: "Fluxo simples",
    sec_how_title: "Três etapas. Sem enrolação.",
    sec_faq_label: "Dúvidas?",
    sec_faq_title: "Perguntas Frequentes",
    ph_text: "https://www.instagram.com/exemplo/... ou @usuario",
  },
  id: {
    nav_downloader: "Pengunduh",
    nav_features: "Fitur",
    nav_how: "Cara kerja",
    nav_faq: "FAQ",
    nav_cta: "Mulai mengunduh",
    hero_badge: "100% gratis · Tanpa iklan · Tanpa login · Tanpa batas",
    tab_photo: "Foto",
    tab_video: "Video",
    tab_reels: "Reels",
    tab_story: "Story",
    tab_highlights: "Sorotan",
    tab_audio: "Audio",
    tab_dp: "Profil (DP)",
    card_title: "Tempelkan tautan Anda di bawah",
    paste_btn: "Tempel",
    download_btn: "Unduh",
    hero_sub: "Reels, postingan, carousel, foto profil, story dan sorotan — diunduh dalam kualitas penuh. Gratis dan bebas iklan: tidak ada yang disimpan.",
    hint: "Bekerja dengan reels, postingan, carousel, profil, stories dan sorotan. Tempelkan tautan Instagram apa pun atau @username.",
    install_app: "Pasang aplikasi",
    sec_features_label: "Fitur",
    sec_features_title: "Dibuat untuk kecepatan, kejelasan dan privasi total",
    sec_how_label: "Alur mudah",
    sec_how_title: "Tiga langkah mudah.",
    sec_faq_label: "Pertanyaan?",
    sec_faq_title: "Pertanyaan yang Sering Diajukan",
    ph_text: "https://www.instagram.com/contoh/... atau @username",
  },
  fr: {
    nav_downloader: "Téléchargeur",
    nav_features: "Fonctionnalités",
    nav_how: "Comment ça marche",
    nav_faq: "FAQ",
    nav_cta: "Commencer",
    hero_badge: "100% gratuit · Sans pub · Sans connexion · Illimité",
    tab_photo: "Photo",
    tab_video: "Vidéo",
    tab_reels: "Reels",
    tab_story: "Story",
    tab_highlights: "Highlights",
    tab_audio: "Audio",
    tab_dp: "Profil (DP)",
    card_title: "Collez votre lien ci-dessous",
    paste_btn: "Coller",
    download_btn: "Télécharger",
    hero_sub: "Reels, publications, carrousels, photos de profil, stories et highlights — téléchargés en qualité maximale. Totalement gratuit et sans publicité.",
    hint: "Compatible avec reels, publications, carrousels, profils, stories et highlights. Collez n'importe quel lien Instagram ou @nom d'utilisateur.",
    install_app: "Installer l'appli",
    sec_features_label: "Fonctionnalités",
    sec_features_title: "Conçu pour la vitesse, la simplicité et la confidentialité",
    sec_how_label: "Processus simple",
    sec_how_title: "Trois étapes faciles.",
    sec_faq_label: "Questions ?",
    sec_faq_title: "Foire Aux Questions",
    ph_text: "https://www.instagram.com/exemple/... ou @nom",
  },
  de: {
    nav_downloader: "Downloader",
    nav_features: "Funktionen",
    nav_how: "So funktioniert's",
    nav_faq: "FAQ",
    nav_cta: "Jetzt herunterladen",
    hero_badge: "100% kostenlos · Werbefrei · Ohne Login · Unbegrenzt",
    tab_photo: "Foto",
    tab_video: "Video",
    tab_reels: "Reels",
    tab_story: "Story",
    tab_highlights: "Highlights",
    tab_audio: "Audio",
    tab_dp: "Profil (DP)",
    card_title: "Fügen Sie Ihren Link unten ein",
    paste_btn: "Einfügen",
    download_btn: "Herunterladen",
    hero_sub: "Reels, Beiträge, Karussells, Profilbilder, Stories und Highlights — in voller Originalqualität. Vollkommen kostenlos und werbefrei: nichts wird gespeichert.",
    hint: "Unterstützt Reels, Beiträge, Karussells, Profilseiten, Stories und Highlights. Fügen Sie einen Instagram-Link oder @Benutzernamen ein.",
    install_app: "App installieren",
    sec_features_label: "Funktionen",
    sec_features_title: "Schnell, einfach und mit vollem Datenschutz",
    sec_how_label: "Einfacher Ablauf",
    sec_how_title: "Drei einfache Schritte.",
    sec_faq_label: "Fragen?",
    sec_faq_title: "Häufig gestellte Fragen",
    ph_text: "https://www.instagram.com/beispiel/... oder @benutzer",
  },
  tr: {
    nav_downloader: "İndirici",
    nav_features: "Özellikler",
    nav_how: "Nasıl Çalışır",
    nav_faq: "SSS",
    nav_cta: "İndirmeye başla",
    hero_badge: "%100 ücretsiz · Reklamsız · Giriş yok · Limitsiz",
    tab_photo: "Fotoğraf",
    tab_video: "Video",
    tab_reels: "Reels",
    tab_story: "Hikaye",
    tab_highlights: "Öne Çıkanlar",
    tab_audio: "Ses",
    tab_dp: "Profil (DP)",
    card_title: "Bağlantınızı aşağıya yapıştırın",
    paste_btn: "Yapıştır",
    download_btn: "İndir",
    hero_sub: "Reels, gönderiler, kaydırmalı postlar, profil resimleri, hikayeler ve öne çıkanlar — tam kalitede cihazınıza aktarılır. Tamamen ücretsiz ve reklamsız.",
    hint: "Reels, gönderiler, kaydırmalı gönderiler, profiller, hikayeler ve öne çıkanlar ile çalışır. Herhangi bir Instagram bağlantısını veya @kullanıcıadını yapıştırın.",
    install_app: "Uygulamayı yükle",
    sec_features_label: "Özellikler",
    sec_features_title: "Hız, netlik ve tam gizlilik için geliştirildi",
    sec_how_label: "Kolay Akış",
    sec_how_title: "Üç basit adım.",
    sec_faq_label: "Sorular?",
    sec_faq_title: "Sıkça Sorulan Sorular",
    ph_text: "https://www.instagram.com/ornek/... veya @kullanici",
  },
  ar: {
    nav_downloader: "أداة التنزيل",
    nav_features: "المميزات",
    nav_how: "كيف يعمل",
    nav_faq: "الأسئلة الشائعة",
    nav_cta: "ابدأ التنزيل",
    hero_badge: "مجاني 100% · بدون إعلانات · بدون تسجيل · بلا حدود",
    tab_photo: "صور",
    tab_video: "فيديو",
    tab_reels: "ريلز",
    tab_story: "ستوري",
    tab_highlights: "هايلايت",
    tab_audio: "صوت",
    tab_dp: "صورة الحساب",
    card_title: "الصق الرابط أدناه",
    paste_btn: "لصق",
    download_btn: "تنزيل",
    hero_sub: "ريلز، منشورات، صور مجمعة، صور الملف الشخصي، ستوريات وهايلايت — بجودة أصلية كاملة مباشرة على جهازك. مجاني وبدون إعلانات تماماً.",
    hint: "يدعم الريلز والمنشورات والصور والملفات الشخصية والقصص والهايلايت. الصق أي رابط أو اسم مستخدم @username.",
    install_app: "تثبيت التطبيق",
    sec_features_label: "المميزات",
    sec_features_title: "مبني للسرعة والوضوح والخصوصية الكاملة",
    sec_how_label: "خطوات بسيطة",
    sec_how_title: "ثلاث خطوات فقط دون أي تعقيد.",
    sec_faq_label: "أسئلة شائعة؟",
    sec_faq_title: "الأسئلة الأكثر تكراراً",
    ph_text: "https://www.instagram.com/example/... أو @username",
  },
  hi: {
    nav_downloader: "डाउनलोडर",
    nav_features: "विशेषताएं",
    nav_how: "यह कैसे काम करता है",
    nav_faq: "अक्सर पूछे जाने वाले सवाल",
    nav_cta: "डाउनलोड शुरू करें",
    hero_badge: "100% मुफ्त · विज्ञापन-मुक्त · बिना लॉगिन · असीमित",
    tab_photo: "फोटो",
    tab_video: "वीडियो",
    tab_reels: "रील्स",
    tab_story: "स्टोरी",
    tab_highlights: "हाइलाइट्स",
    tab_audio: "ऑडियो",
    tab_dp: "प्रोफ़ाइल फ़ोटो",
    card_title: "अपना इंस्टाग्राम लिंक नीचे पेस्ट करें",
    paste_btn: "पेस्ट करें",
    download_btn: "डाउनलोड करें",
    hero_sub: "रील्स, पोस्ट, कैरूसेल, प्रोफ़ाइल फ़ोटो, स्टोरीज़ और हाइलाइट्स — सीधे आपके डिवाइस पर पूरी गुणवत्ता में। पूरी तरह से मुफ़्त और विज्ञापन-मुक्त: कुछ भी कभी सेव नहीं किया जाता।",
    hint: "रील्स, पोस्ट, कैरूसेल, प्रोफ़ाइल पेज, स्टोरीज़ और हाइलाइट्स के साथ काम करता है। कोई भी इंस्टाग्राम लिंक या @यूज़रनेम पेस्ट करें।",
    install_app: "ऐप इंस्टॉल करें",
    sec_features_label: "विशेषताएं",
    sec_features_title: "गति, स्पष्टता और पूर्ण गोपनीयता के लिए निर्मित",
    sec_how_label: "सरल प्रक्रिया",
    sec_how_title: "तीन आसान चरण। कोई झंझट नहीं।",
    sec_faq_label: "कोई सवाल?",
    sec_faq_title: "अक्सर पूछे जाने वाले प्रश्न",
    ph_text: "https://www.instagram.com/example/... या @username",
  },
};

const I18N_LANGS = {
  en: { name: "English", flag: "/images/flags/us.svg" },
  es: { name: "Español", flag: "/images/flags/es.svg" },
  pt: { name: "Português", flag: "/images/flags/br.svg" },
  id: { name: "Bahasa Indonesia", flag: "/images/flags/id.svg" },
  fr: { name: "Français", flag: "/images/flags/fr.svg" },
  de: { name: "Deutsch", flag: "/images/flags/de.svg" },
  tr: { name: "Türkçe", flag: "/images/flags/tr.svg" },
  ar: { name: "العربية", flag: "/images/flags/ar.svg" },
  hi: { name: "हिन्दी", flag: "/images/flags/in.svg" }
};

function currentLanguage() {
  // Check URL pathname first: e.g. /en/photo, /hi, /es/video
  const segs = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (segs.length > 0 && I18N_DICT[segs[0].toLowerCase()]) {
    return segs[0].toLowerCase();
  }
  // Check localStorage
  try {
    const saved = localStorage.getItem("instadrop_lang");
    if (saved && I18N_DICT[saved]) return saved;
  } catch (e) {}
  return "en";
}

const INTERNAL_SLUGS = new Set(["photo", "video", "reels", "story", "highlights", "audio", "dp", "terms", "privacy"]);

function updateNavigationLinks(lang) {
  // Update feature tabs and internal feature/legal links to route with /:lang/:feature
  const links = document.querySelectorAll("a[href]");
  for (const a of links) {
    if (a.classList.contains("app-brand")) {
      a.setAttribute("href", "/" + lang);
      continue;
    }
    const rawHref = a.getAttribute("href") || "";
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("http") || rawHref.startsWith("mailto:")) continue;
    const clean = rawHref.replace(/^\/+/, "").replace(/^[a-z]{2}\//i, "").replace(/\.html$/, "");
    if (INTERNAL_SLUGS.has(clean)) {
      a.setAttribute("href", "/" + lang + "/" + clean);
    }
  }
}

function updateLanguageUrl(lang) {
  const pathname = window.location.pathname.replace(/^\/+|\/+$/g, '');
  const segs = pathname ? pathname.split('/').filter(Boolean) : [];
  let feature = "";
  if (segs.length > 0 && I18N_DICT[segs[0].toLowerCase()]) {
    feature = segs.slice(1).join('/');
  } else if (segs.length > 0) {
    feature = segs.join('/');
  }
  feature = feature.replace(/\.html$/, '');
  const newPath = '/' + lang + (feature ? '/' + feature : '');
  const search = window.location.search || '';
  const hash = window.location.hash || '';
  if (window.location.pathname !== newPath) {
    try {
      history.pushState({ lang, feature }, '', newPath + search + hash);
    } catch (e) {}
  }
  updateNavigationLinks(lang);
}

function t(enStr) {
  if (window.InstadropI18n && typeof window.InstadropI18n.t === "function") {
    return window.InstadropI18n.t(enStr, currentLanguage());
  }
  return enStr;
}

function applyLanguage(lang) {
  if (!I18N_DICT[lang]) lang = "en";
  const dict = I18N_DICT[lang];
  document.documentElement.setAttribute("lang", lang);
  document.documentElement.setAttribute("dir", lang === "ar" ? "rtl" : "ltr");

  const labelEl = document.getElementById("currentLangLabel");
  if (labelEl) labelEl.textContent = lang.toUpperCase();

  const flagEl = document.getElementById("currentLangFlag");
  if (flagEl && I18N_LANGS[lang]) {
    if (flagEl.tagName === "IMG") {
      flagEl.src = I18N_LANGS[lang].flag;
    } else {
      flagEl.innerHTML = '<img class="lang-flag" src="' + I18N_LANGS[lang].flag + '" alt="" width="18" height="18">';
    }
  }

  // Translate the entire page DOM (headings, badges, buttons, placeholders, stats, features, steps, FAQs, footer, etc.)
  if (window.InstadropI18n && typeof window.InstadropI18n.translateFullDOM === "function") {
    window.InstadropI18n.translateFullDOM(lang);
  }

  // update all [data-i18n] nodes
  const nodes = document.querySelectorAll("[data-i18n]");
  for (const el of nodes) {
    const k = el.getAttribute("data-i18n");
    if (dict[k]) {
      const svg = el.querySelector("svg");
      if (svg) {
        const cloneSvg = svg.cloneNode(true);
        el.textContent = " " + dict[k];
        el.prepend(cloneSvg);
      } else {
        el.textContent = dict[k];
      }
    }
  }

  // update active class in dropdowns & side-menu
  const items = document.querySelectorAll(".lang-dd .lang-item, .side-lang-item");
  for (const it of items) {
    it.classList.toggle("dd-active", it.getAttribute("data-lang") === lang);
  }

  updateNavigationLinks(lang);
  if (typeof renderHistory === "function") {
    try { renderHistory(); } catch (e) {}
  }
}

function setLanguage(lang) {
  try { localStorage.setItem("instadrop_lang", lang); } catch (e) {}
  applyLanguage(lang);
  updateLanguageUrl(lang);
}

function initLanguages() {
  const lang = currentLanguage();
  applyLanguage(lang);

  const items = document.querySelectorAll(".lang-dd .lang-item, .side-lang-item");
  for (const it of items) {
    it.addEventListener("click", () => {
      const choice = it.getAttribute("data-lang");
      if (choice) {
        setLanguage(choice);
        const ddBtn = document.querySelector(".lang-dd .lang-btn");
        if (ddBtn) ddBtn.blur();
      }
    });
  }

  window.addEventListener('popstate', () => {
    applyLanguage(currentLanguage());
  });
}
initLanguages();

/* navbar scroll border + section scrollspy */
const siteNav = document.getElementById("siteNav");
const onNavScroll = () => { if (siteNav) siteNav.classList.toggle("scrolled", window.scrollY > 35); };
window.addEventListener("scroll", onNavScroll, { passive: true });
onNavScroll();

const spySections = ["downloader", "features", "how", "faq"];
const navSpy = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    for (const link of document.querySelectorAll(".nav-link")) {
      link.classList.toggle("navbar-active", link.getAttribute("href") === "#" + en.target.id);
    }
  }
}, { rootMargin: "-35% 0px -55% 0px" });
for (const id of spySections) {
  const el = document.getElementById(id);
  if (el) navSpy.observe(el);
}

/* ---------------- mobile hamburger menu ---------------- */
const hamburgerBtn = document.getElementById("hamburgerBtn");
const sideNav = document.getElementById("sideNav");
const sideOverlay = document.getElementById("sideOverlay");
const setSideOpen = (open) => {
  if (!sideNav) return;
  sideNav.classList.toggle("open", open);
  sideNav.setAttribute("aria-hidden", String(!open));
  if (sideOverlay) {
    sideOverlay.classList.toggle("visible", open);
    sideOverlay.setAttribute("aria-hidden", String(!open));
  }
  if (hamburgerBtn) {
    hamburgerBtn.classList.toggle("hamburger-open", open);
    hamburgerBtn.setAttribute("aria-expanded", String(open));
  }
  document.body.style.overflow = open ? "hidden" : "";
};
if (hamburgerBtn) {
  hamburgerBtn.addEventListener("click", () => setSideOpen(!sideNav.classList.contains("open")));
  if (sideOverlay) sideOverlay.addEventListener("click", () => setSideOpen(false));
  if (sideNav) sideNav.addEventListener("click", (e) => { if (e.target.closest("a")) setSideOpen(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setSideOpen(false); });
  window.addEventListener("resize", () => { if (window.innerWidth > 1023) setSideOpen(false); });
}

/* ---------------- PWA install button (hamburger menu) ---------------- */
let deferredInstallPrompt = null;
const installPwaBtn = document.getElementById("installPwaBtn");
const installPwaText = document.getElementById("installPwaText");

function markPwaInstalled() {
  if (!installPwaBtn) return;
  installPwaBtn.classList.add("is-installed");
  installPwaBtn.innerHTML = '<svg class="ic" style="width:17px;height:17px;"><use href="#i-check"/></svg><span>' + t("App installed") + '</span>';
}

if (isStandaloneApp()) {
  markPwaInstalled();
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  markPwaInstalled();
  toast(t("Open it anytime right from your home screen."), t("Instadrop installed"));
});

if (installPwaBtn) {
  installPwaBtn.addEventListener("click", async () => {
    setSideOpen(false);
    if (isStandaloneApp() || installPwaBtn.classList.contains("is-installed")) {
      toast(t("Instadrop is already installed on your device."), t("App installed"));
      return;
    }
    if (deferredInstallPrompt) {
      try {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === "accepted") {
          deferredInstallPrompt = null;
          markPwaInstalled();
        }
      } catch (e) {}
      return;
    }
    const ua = navigator.userAgent || "";
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIOS) {
      toast(t("Tap Share in Safari, then tap 'Add to Home Screen'."), t("Install Instadrop"));
    } else {
      toast(t("Open your browser menu (⋮) and tap 'Install app' or 'Add to Home screen'."), t("Install Instadrop"));
    }
  });
}

/* ---------------- scroll reveal ---------------- */
const revealEls = document.querySelectorAll(".reveal");
if ("IntersectionObserver" in window) {
  let ioFired = false;
  const revealObs = new IntersectionObserver((entries, obs) => {
    ioFired = true;
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      en.target.classList.add("in-view");
      obs.unobserve(en.target);
    }
  }, { threshold: 0.08, rootMargin: "0px 0px -4% 0px" });
  for (const el of revealEls) revealObs.observe(el);
  setTimeout(() => {
    if (!ioFired) {
      for (const el of revealEls) el.classList.add("in-view");
    }
  }, 1200);
} else {
  for (const el of revealEls) el.classList.add("in-view");
}

/* ---------------- header search + demo chips ---------------- */

const scrollToCardBtn = document.getElementById("scrollToCardBtn");
if (scrollToCardBtn) {
  scrollToCardBtn.addEventListener("click", () => {
    urlInput.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => urlInput.focus(), 500);
  });
}

const focusDownloader = () => {
  urlInput.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => urlInput.focus(), 500);
};
if (["reel", "profile", "audio"].includes((location.hash || "").replace(/^#/, ""))) {
  setTimeout(focusDownloader, 100);
}

/* ---------------- auto-shift feature tab (photo / video / reels / story / highlights / dp) ---------------- */

const FEATURE_META = {
  photo: {
    badgeIcon: "#i-image",
    badgeText: "Original Resolution · Single & Carousels",
    h1Accent: "Instagram Photo",
    h1Rest: " Downloader",
    cardTitle: "Paste your Instagram photo or carousel link below",
    btnIcon: "#i-download",
    btnText: "Download Photo",
    hintHtml: "Supports single Instagram photo posts and multi-photo carousels (<b>instagram.com/p/…</b>) — saves every slide at its original pixel resolution.",
    placeholder: "https://www.instagram.com/p/example/..."
  },
  video: {
    badgeIcon: "#i-video",
    badgeText: "HD MP4 · Original quality · No watermark",
    h1Accent: "Instagram Video",
    h1Rest: " Downloader",
    cardTitle: "Paste your Instagram video link below",
    btnIcon: "#i-download",
    btnText: "Download Video",
    hintHtml: "Supports single video posts (<b>instagram.com/p/…</b>), IGTV videos (<b>instagram.com/tv/…</b>), reels and multi-video carousels at original resolution.",
    placeholder: "https://www.instagram.com/p/example/... or /tv/..."
  },
  reels: {
    badgeIcon: "#i-reel",
    badgeText: "Full HD Reels · With Audio · No watermark",
    h1Accent: "Instagram Reels",
    h1Rest: " Downloader",
    cardTitle: "Paste your Instagram Reel link below",
    btnIcon: "#i-download",
    btnText: "Download Reel",
    hintHtml: "Works with any public Instagram Reel link (<b>instagram.com/reel/…</b> or <b>instagram.com/reels/…</b>) — saves the original MP4 video, cover thumbnail, or MP3 audio.",
    placeholder: "https://www.instagram.com/reel/example/..."
  },
  story: {
    badgeIcon: "#i-clock",
    badgeText: "Anonymous · Original quality · No login",
    h1Accent: "Instagram Story",
    h1Rest: " Downloader",
    cardTitle: "Paste your Instagram Story link below",
    btnIcon: "#i-download",
    btnText: "Download Story",
    hintHtml: "Paste any public story link (<b>instagram.com/stories/username/…</b>) or <a href=\"/highlights\">story highlight link</a> to view and download the media anonymously.",
    placeholder: "https://www.instagram.com/stories/username/..."
  },
  highlights: {
    badgeIcon: "#i-star",
    badgeText: "Full Highlight Albums · HD Videos & Photos",
    h1Accent: "Instagram Highlights",
    h1Rest: " Downloader",
    cardTitle: "Paste your Instagram Highlight link below",
    btnIcon: "#i-download",
    btnText: "Download Highlights",
    hintHtml: "Works with any public Instagram Highlight link (<b>instagram.com/stories/highlights/…</b>) — loads all photos and videos in the highlight album.",
    placeholder: "https://www.instagram.com/stories/highlights/1789..."
  },
  audio: {
    badgeIcon: "#i-music",
    badgeText: "Reel to MP3 · In-Browser Conversion · Free",
    h1Accent: "Instagram Audio",
    h1Rest: " to MP3 Downloader",
    cardTitle: "Paste your Reel or video link to extract MP3 audio",
    btnIcon: "#i-music",
    btnText: "Extract Audio",
    hintHtml: "Paste any Instagram Reel or video post link — then tap <b>Audio (MP3)</b> on the result to convert and save the soundtrack directly to your device.",
    placeholder: "https://www.instagram.com/reel/example/..."
  },
  dp: {
    badgeIcon: "#i-user",
    badgeText: "Full-Size DP Viewer · @username or URL",
    h1Accent: "Instagram DP",
    h1Rest: " & Profile Picture Downloader",
    cardTitle: "Enter an Instagram @username or profile link",
    btnIcon: "#i-download",
    btnText: "Download Profile Picture",
    hintHtml: "Type any bare <b>@username</b> (e.g. <b>@instagram</b>) or paste a full profile URL (<b>instagram.com/username</b>) to view their bio, stats and full-size DP.",
    placeholder: "@username or https://www.instagram.com/username/"
  }
};

function currentFeatureSlug() {
  const activeTab = document.querySelector(".feature-tabs .feature-tab.active");
  if (activeTab) {
    const i18nKey = activeTab.getAttribute("data-i18n") || "";
    const fromKey = i18nKey.replace(/^tab_/, "");
    if (FEATURE_META[fromKey]) return fromKey;
  }
  const segs = window.location.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  for (const seg of segs) {
    const clean = seg.toLowerCase().replace(/\.html$/, "");
    if (FEATURE_META[clean]) return clean;
  }
  return "photo";
}

function detectFeatureFromInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/instagram\.com\/stories\/highlights\//i.test(s)) return "highlights";
  if (/instagram\.com\/stories\//i.test(s)) return "story";
  if (/instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?reels?\//i.test(s)) {
    return currentFeatureSlug() === "audio" ? "audio" : "reels";
  }
  if (/instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?tv\//i.test(s)) {
    return currentFeatureSlug() === "audio" ? "audio" : "video";
  }
  if (/instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?p\//i.test(s)) {
    const cur = currentFeatureSlug();
    if (cur === "video" || cur === "audio") return cur;
    return "photo";
  }
  const prof = s.match(/instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:\?.*)?$/i);
  if (prof && !/^(reel|p|reels|tv|stories|highlights)$/i.test(prof[1])) return "dp";
  if (/^@?[A-Za-z0-9._]{1,30}$/.test(s) && !/^https?$/i.test(s)) return "dp";
  return null;
}

function detectFeatureFromResolvedMedia(input, data) {
  const s = String(input || "").trim();
  const isReelUrl = /instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?reels?\//i.test(s);
  const isTvUrl = /instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?tv\//i.test(s);
  const items = (data && Array.isArray(data.items)) ? data.items : [];
  const hasVideo = items.some((it) => it.kind === "video");
  const cur = currentFeatureSlug();

  if (cur === "audio" && hasVideo) return "audio";
  if (!hasVideo) return "photo";
  if (isReelUrl) return "reels";
  if (isTvUrl) return "video";
  // For /p/ links that contain video: shift from Photo/Story/Highlights/DP to Reels (single clip) or Video (carousel)
  const nonCoverCount = items.filter((it) => !it.isCover).length;
  if (cur === "video") return "video";
  if (cur === "reels") return "reels";
  return nonCoverCount > 1 ? "video" : "reels";
}

function autoShiftFeatureTab(targetSlug, updateHistoryUrl = true) {
  if (!targetSlug || !FEATURE_META[targetSlug]) return;
  const tabs = document.querySelectorAll(".feature-tabs .feature-tab");
  if (!tabs.length) return;

  let changed = false;
  for (const tab of tabs) {
    const key = (tab.getAttribute("data-i18n") || "").replace(/^tab_/, "");
    const isMatch = key === targetSlug;
    if (isMatch && !tab.classList.contains("active")) changed = true;
    tab.classList.toggle("active", isMatch);
    if (isMatch) {
      tab.setAttribute("aria-current", "page");
    } else {
      tab.removeAttribute("aria-current");
    }
  }

  const pathname = window.location.pathname.replace(/^\/+|\/+$/g, "");
  const segs = pathname ? pathname.split("/").filter(Boolean) : [];
  const isDedicatedFeatureRoute = segs.some((seg) => FEATURE_META[seg.toLowerCase().replace(/\.html$/, "")]);

  if (changed && isDedicatedFeatureRoute) {
    const meta = FEATURE_META[targetSlug];
    const badgeEl = document.querySelector(".hero-left .hero-badge");
    if (badgeEl && !badgeEl.hasAttribute("data-i18n")) {
      badgeEl.innerHTML = '<svg class="ic"><use href="' + meta.badgeIcon + '"/></svg> ' + t(meta.badgeText);
    }
    const h1El = document.querySelector(".hero-left h1");
    if (h1El) {
      h1El.innerHTML = '<span class="accent">' + t(meta.h1Accent) + '</span>' + t(meta.h1Rest);
    }
    const titleEl = document.querySelector(".download-card .card-title");
    if (titleEl && !titleEl.hasAttribute("data-i18n")) {
      titleEl.textContent = t(meta.cardTitle);
    }
    if (downloadBtn && !downloadBtn.hasAttribute("data-i18n")) {
      downloadBtn.innerHTML = '<svg class="ic" style="width:18px;height:18px;"><use href="' + meta.btnIcon + '"/></svg> ' + t(meta.btnText);
    }
    const hintEl = document.querySelector(".download-card p.hint");
    if (hintEl && !hintEl.hasAttribute("data-i18n")) {
      hintEl.innerHTML = meta.hintHtml;
    }
    const phCopies = document.querySelectorAll(".ph-marquee .ph-copy");
    for (const ph of phCopies) {
      ph.textContent = meta.placeholder;
    }
  }

  if (updateHistoryUrl && changed) {
    const lang = currentLanguage();
    const newPath = isDedicatedFeatureRoute ? ("/" + lang + "/" + targetSlug) : window.location.pathname;
    if (window.location.pathname !== newPath) {
      try {
        history.replaceState({ lang, feature: targetSlug }, "", newPath + (window.location.search || "") + (window.location.hash || ""));
      } catch (e) {}
    }
    updateNavigationLinks(lang);
  }
}

const inputWrap = document.querySelector(".input-wrap");
const phScroll = document.querySelector(".ph-scroll");
const phMarquee = document.querySelector(".ph-marquee");
if (inputWrap && urlInput) {
  const syncPh = () => {
    inputWrap.classList.toggle("has-val", urlInput.value.length > 0);
    const detected = detectFeatureFromInput(urlInput.value);
    if (detected) autoShiftFeatureTab(detected, true);
  };
  urlInput.addEventListener("input", syncPh);
  urlInput.addEventListener("paste", () => setTimeout(syncPh, 0));
  syncPh();
}
if (phScroll && phMarquee) {
  const syncMarq = () => phMarquee.classList.toggle("marq-on", phMarquee.scrollWidth > phScroll.clientWidth);
  window.addEventListener("resize", syncMarq);
  syncMarq();
}

const pasteBtn = document.getElementById("pasteBtn");
if (pasteBtn) {
  pasteBtn.addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        showError(t("Clipboard is empty — copy an Instagram link first, then press Paste."));
        return;
      }
      urlInput.value = text.trim();
      if (inputWrap) inputWrap.classList.add("has-val");
      errorEl.classList.add("hidden");
      const detected = detectFeatureFromInput(urlInput.value);
      if (detected) autoShiftFeatureTab(detected, true);
      if (parseInput(urlInput.value).kind !== "unknown") downloadBtn.click();
    } catch (e) {
      showError(t("Couldn't read the clipboard — press Ctrl+V inside the box instead."));
      urlInput.focus();
    }
  });
}

/* ---------------- prefill via ?url= (Apple Shortcuts / share sheet) ---------------- */

function extractInstaFromText(s) {
  if (!s) return null;
  const m = String(s).match(/https?:\/\/[^\s"'<>]*instagram\.com\/[^\s"'<>]*/i);
  if (m) return m[0];
  const m2 = String(s).trim().match(/^@?[A-Za-z0-9._]{1,30}$/);
  return m2 ? m2[0] : null;
}
function prefillFromQuery() {
  const params = new URLSearchParams(location.search);
  let raw = params.get("url") || params.get("u") || params.get("text") || params.get("title");
  if (!raw) {
    const combo = [params.get("title"), params.get("text")].filter(Boolean).join(" ");
    raw = extractInstaFromText(combo);
  } else {
    const found = extractInstaFromText(raw);
    if (found && /^https?:\/\//i.test(found)) raw = found;
  }
  if (!raw) return;
  const val = String(raw).trim();
  if (/shortcut[- ]?input/i.test(val)) return;
  if (!/^https?:\/\//i.test(val) && !/^@?[A-Za-z0-9._]{1,30}$/.test(val)) return;
  urlInput.value = val;
  if (typeof inputWrap !== "undefined" && inputWrap) inputWrap.classList.add("has-val");
  errorEl.classList.add("hidden");
  history.replaceState(null, "", location.pathname + location.hash);
  setTimeout(() => downloadBtn.click(), 350);
}
prefillFromQuery();

for (const faq of document.querySelectorAll("details.accordion")) {
  faq.addEventListener("toggle", () => faq.classList.toggle("accordion-open", faq.open));
}

/* ---------------- helpers ---------------- */

function extractShortcode(url) {
  const m = String(url).trim().match(/instagram\.com\/(?:[A-Za-z0-9._]{1,30}\/)?(?:reel|p|reels|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

function parseInput(raw) {
  const s = String(raw).trim();
  if (/instagram\.com\/stories\/highlights\//.test(s)) return { kind: "highlight", url: s };
  if (/instagram\.com\/stories\//.test(s)) return { kind: "story", url: s };
  const code = extractShortcode(s);
  if (code) return { kind: "post", code };
  const prof = s.match(/instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:\?.*)?$/);
  if (prof && !/^(reel|p|reels|tv|stories|highlights)$/.test(prof[1])) return { kind: "dp", username: prof[1] };
  if (/^[A-Za-z0-9._]{1,30}$/.test(s)) return { kind: "dp", username: s };
  return { kind: "unknown" };
}

/* Some Instagram CDN hosts serve media with `Cross-Origin-Resource-Policy:
   same-origin` and no CORS headers, so a direct fetch() of the bytes is
   blocked. These CORS-friendly proxies re-serve the file server-side and are
   only tried when the direct fetch (and its retry) both fail. */
const MEDIA_PROXIES = [
  { name: "allorigins", build: (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u) },
  { name: "codetabs",   build: (u) => "https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(u) },
];

async function fetchBlob(url, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await withApiTimeout(fetchLike(url), 60000, "The media host is busy right now.");
      if (!res.ok) throw new Error("Download failed (HTTP " + res.status + ").");
      return await res.blob();
    } catch (e) {
      lastErr = e;
    }
    if (i < tries - 1) await sleep(2500);
  }
  if (!isWorkerUrl(url)) {
    for (const proxy of MEDIA_PROXIES) {
      try {
        const res = await withApiTimeout(fetchLike(proxy.build(url)), 45000, proxy.name + " timed out.");
        if (!res.ok) continue;
        const b = await res.blob();
        if (b && b.size > 0) return b;
      } catch (e) { lastErr = e; }
    }
  }
  throw lastErr;
}

function isStandaloneApp() {
  try {
    if (matchMedia("(display-mode: standalone)").matches) return true;
    if (navigator.standalone === true) return true;
    if (document.referrer.indexOf("android-app://") === 0) return true;
  } catch (e) {}
  return false;
}

function triggerSave(blob, filename) {
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 15000);
}

function toast(msg, title) {
  var tEl = document.getElementById("instaToast");
  if (!tEl) {
    tEl = document.createElement("div");
    tEl.id = "instaToast";
    tEl.className = "insta-toast";
    tEl.setAttribute("role", "status");
    tEl.setAttribute("aria-live", "polite");
    tEl.innerHTML =
      '<img class="insta-toast-icon" src="/images/logo.png" alt="" width="36" height="36">' +
      '<div class="insta-toast-body">' +
        '<div class="insta-toast-title"></div>' +
        '<div class="insta-toast-msg"></div>' +
      '</div>' +
      '<button class="insta-toast-close" type="button" aria-label="Dismiss">' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
      '</button>';
    tEl.querySelector(".insta-toast-close").addEventListener("click", function () {
      tEl.classList.remove("show");
      clearTimeout(tEl._tm);
    });
    document.body.appendChild(tEl);
  }
  var titleEl = tEl.querySelector(".insta-toast-title");
  var msgEl = tEl.querySelector(".insta-toast-msg");
  titleEl.textContent = title || "Instadrop";
  msgEl.textContent = msg;
  tEl.classList.add("show");
  clearTimeout(tEl._tm);
  tEl._tm = setTimeout(function () { tEl.classList.remove("show"); }, 4500);
}

function fmtDuration(sec) {
  if (!isFinite(sec) || sec <= 0) return "";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ":" + String(s).padStart(2, "0");
}

function fmtCount(n) {
  if (n == null || !isFinite(n) || n <= 0) return "";
  if (n >= 1000000) return (n / 1000000).toFixed((n % 1000000) ? 1 : 0) + "M";
  if (n >= 1000) return (n / 1000).toFixed((n % 1000) ? 1 : 0) + "K";
  return String(n);
}

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.classList.remove("hidden");
}
function setBusy(on, text) {
  downloadBtn.disabled = on;
  if (text) spinnerText.textContent = text;
  spinnerCtn.classList.toggle("hidden", !on);
}
function scrollToResults() {
  resultCtn.scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ---------------- history ---------------- */

function loadHistory() {
  try { return JSON.parse(localStorage.getItem("instadrop_history") || "[]"); } catch (e) { return []; }
}
function saveHistory(h) {
  try { localStorage.setItem("instadrop_history", JSON.stringify(h.slice(0, 8))); } catch (e) {}
}
function addHistory(entry) {
  const h = loadHistory().filter(x => !(x.kind === entry.kind && x.label === entry.label));
  h.unshift(entry);
  saveHistory(h);
  renderHistory();
}
function renderHistory() {
  if (!histRow) return;
  const h = loadHistory();
  histRow.classList.toggle("hidden", h.length === 0);
  histRow.innerHTML = "";
  if (!h.length) return;
  const lbl = document.createElement("span");
  lbl.className = "lbl";
  lbl.textContent = t("Recent:");
  histRow.appendChild(lbl);
  for (const entry of h) {
    const c = document.createElement("button");
    c.className = "chip";
    c.textContent = entry.label;
    c.addEventListener("click", () => {
      urlInput.value = entry.input;
      if (inputWrap) inputWrap.classList.add("has-val");
      downloadBtn.click();
    });
    histRow.appendChild(c);
  }
  const cl = document.createElement("button");
  cl.className = "chip clear";
  cl.textContent = t("clear");
  cl.addEventListener("click", () => { saveHistory([]); renderHistory(); });
  histRow.appendChild(cl);
}
renderHistory();

/* ---------------- ffmpeg (audio -> mp3) ---------------- */

let ffmpegReady = null;

function getFfmpeg() {
  if (ffmpegReady) return ffmpegReady;
  ffmpegReady = (async () => {
    const coreJs = await (await fetch(FFMPEG_CORE)).text();
    const coreUrl = URL.createObjectURL(new Blob([coreJs], { type: "text/javascript" }));
    const frag = btoa(JSON.stringify({ wasmURL: FFMPEG_WASM, workerURL: "" }));
    const msbo = coreUrl + "#" + frag;
    const src =
      "importScripts(" + JSON.stringify(coreUrl) + ");\n" +
      "self.onmessage = async (e) => {\n" +
      "  if (e.data.load) {\n" +
      "    try { self.__mod = await createFFmpegCore({ mainScriptUrlOrBlob: " + JSON.stringify(msbo) + " }); self.postMessage({ ok: true }); }\n" +
      "    catch (err) { self.postMessage({ err: String(err) }); }\n" +
      "  } else if (e.data.data) {\n" +
      "    try {\n" +
      "      const mod = self.__mod;\n" +
      "      mod.FS.writeFile(e.data.input, new Uint8Array(e.data.data));\n" +
      "      const ret = mod.exec(...e.data.args);\n" +
      "      const out = mod.FS.readFile(e.data.output);\n" +
      "      const buf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);\n" +
      "      self.postMessage({ mp3: buf }, [buf]);\n" +
      "    } catch (err) { self.postMessage({ err: String(err) }); }\n" +
      "  }\n" +
      "};\n";
    const worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    await new Promise((resolve, reject) => {
      worker.onmessage = (e) => e.data && e.data.ok ? resolve() : reject(new Error((e.data && e.data.err) || "Failed to start audio converter."));
      worker.onerror = (e) => reject(new Error(e.message));
      worker.postMessage({ load: true });
    });
    return worker;
  })();
  ffmpegReady.catch(() => { ffmpegReady = null; });
  return ffmpegReady;
}

let audioQueue = Promise.resolve();

function convertToMp3(bytes) {
  const run = audioQueue.then(async () => {
    const worker = await getFfmpeg();
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Audio conversion timed out.")), 240000);
      worker.onmessage = (e) => {
        if (e.data && e.data.mp3) { clearTimeout(timeout); resolve(new Uint8Array(e.data.mp3)); }
        else if (e.data && e.data.err) { clearTimeout(timeout); reject(new Error(e.data.err)); }
      };
      worker.onerror = (e) => { clearTimeout(timeout); reject(new Error(e.message)); };
      worker.postMessage({
        input: "in.mp4",
        output: "out.mp3",
        args: ["-i", "in.mp4", "-vn", "-acodec", "libmp3lame", "-q:a", "4", "out.mp3"],
        data: bytes,
      }, [bytes.buffer]);
    });
  });
  audioQueue = run.catch(() => {});
  return run;
}

/* ---------------- UI renderers ---------------- */

function metaBar(rowEl) {
  const meta = document.createElement("div");
  meta.className = "meta";
  const row = document.createElement("div");
  row.className = "row";
  row.appendChild(rowEl);
  meta.appendChild(row);
  return meta;
}

const COPY_ICON = '<svg class="ic-copy" viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M4 1.5H3a2 2 0 0 0-2 2V14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V3.5a2 2 0 0 0-2-2h-1v1h1a1 1 0 0 1 1 1V14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1h1v-1z"/><path d="M9.5 1a.5.5 0 0 1 .5.5v1a.5.5 0 0 1-.5.5h-3a.5.5 0 0 1-.5-.5v-1a.5.5 0 0 1 .5-.5h3zm-3-1A1.5 1.5 0 0 0 5 1.5v1A1.5 1.5 0 0 0 6.5 4h3A1.5 1.5 0 0 0 11 2.5v-1A1.5 1.5 0 0 0 9.5 0h-3z"/></svg>';
const CHECK_ICON = '<svg class="ic-check" viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M13.485 1.431a1.473 1.473 0 0 1 2.104 2.062l-7.84 9.801a1.473 1.473 0 0 1-2.12.04L.431 8.138a1.473 1.473 0 0 1 2.084-2.083l4.111 4.112 6.82-8.69a.486.486 0 0 1 .039-.046z"/></svg>';

async function copyText(text) {
  const value = String(text == null ? "" : text);
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch (e) { /* fall through to the legacy path below */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

function addMetaExtra(metaEl, data) {
  if (!data || !data.meta) return;
  const bits = [];
  if (data.meta.title) bits.push("Highlight: " + data.meta.title);
  if (data.meta.likeCount > 0) bits.push("Likes: " + fmtCount(data.meta.likeCount));
  if (data.meta.commentCount > 0) bits.push("Comments: " + fmtCount(data.meta.commentCount));
  if (data.meta.playCount > 0) bits.push("Plays: " + fmtCount(data.meta.playCount));
  if (bits.length) {
    const stats = document.createElement("div");
    stats.className = "meta-extra";
    stats.textContent = bits.join("  ·  ");
    metaEl.querySelector(".row").appendChild(stats);
  }
  if (data.meta.caption) {
    const full = String(data.meta.caption);
    const cap = document.createElement("div");
    cap.className = "meta-extra caption";

    const text = document.createElement("span");
    text.className = "caption-text";
    text.textContent = full.length > 220 ? full.slice(0, 220) + "…" : full;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "copy-btn";
    copyBtn.title = "Copy caption";
    copyBtn.setAttribute("aria-label", "Copy caption to clipboard");
    copyBtn.innerHTML = COPY_ICON + CHECK_ICON + '<span class="copy-label">' + t("Copy") + '</span>';
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(full);
      const label = copyBtn.querySelector(".copy-label");
      clearTimeout(copyBtn._resetTimer);
      copyBtn.classList.toggle("copied", ok);
      label.textContent = ok ? t("Copied") : t("Copy failed");
      copyBtn._resetTimer = setTimeout(() => {
        copyBtn.classList.remove("copied");
        label.textContent = t("Copy");
      }, 2000);
    });

    cap.appendChild(text);
    cap.appendChild(copyBtn);
    metaEl.appendChild(cap);
  }
}

function wrapResult(htmlEl) {
  const card = document.createElement("div");
  card.className = "result-card";
  card.appendChild(htmlEl);
  return card;
}

/* Profile pics are fetched through a chain of CORS-friendly proxies.
   Instagram serves profile pics (scontent.cdninstagram.com) with
   `Cross-Origin-Resource-Policy: same-origin` and no CORS headers, so the
   browser blocks BOTH the cross-origin <img> preview (the blank box /
   ERR_BLOCKED_BY_RESPONSE.NotSameOrigin, and why the size showed "?x?")
   AND any direct fetch() of the bytes. Each proxy below fetches the image
   server-side and re-serves it with permissive CORS headers, so the bytes
   come back fine. `direct` is tried first in case a CDN host allows it. */
const PIC_PROXIES = [
  { name: "direct",     build: (u) => u },
  { name: "allorigins", build: (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u) },
  { name: "wsrv",       build: (u) => "https://images.weserv.nl/?url=" + encodeURIComponent(u.replace(/^https?:\/\//, "")) },
];

async function fetchProfilePicBytes(url) {
  const proxies = isWorkerUrl(url) ? [PIC_PROXIES[0]] : PIC_PROXIES;
  for (const proxy of proxies) {
    try {
      const res = await withApiTimeout(fetchLike(proxy.build(url)), 20000, proxy.name + " timed out.");
      if (!res.ok) continue;
      const b = await res.blob();
      if (!b || b.size < 512) continue;
      if (b.type && !/^image\//.test(b.type)) continue; // skip HTML/JSON error pages
      return b;
    } catch (e) { /* try next proxy */ }
  }
  return null;
}

async function renderItems(data, opts, input) {
  // If any media URL goes through the Worker /proxy endpoint, fetch the first item
  // before revealing #result so any Cloudflare Turnstile check finishes first.
  const prefetched = new Map();
  const firstWorkerItem = data.items.find((it) => isWorkerUrl(it.url) || isWorkerUrl(it.thumb));
  if (firstWorkerItem) {
    const firstUrl = isWorkerUrl(firstWorkerItem.url) ? firstWorkerItem.url : firstWorkerItem.thumb;
    try {
      const b = await fetchBlob(firstUrl);
      prefetched.set(firstUrl, b);
    } catch (e) { /* fall through; item card will still handle fallback */ }
  }

  const who = document.createElement("span");
  who.className = "who";
  const baseLabel = opts.label || (data.items.length > 1 ? data.items.length + " " + t("media items") : t("1 media item"));
  const coverCount = data.items.filter((it) => it.isCover).length;
  who.textContent = baseLabel + (coverCount ? " · includes cover image" + (coverCount > 1 ? "s" : "") : "");
  const open = document.createElement("a");
  open.className = "open";
  open.href = opts.openUrl;
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  open.textContent = opts.openLabel || t("Open ↗");
  const metaEl = metaBar(who);
  metaEl.querySelector(".row").appendChild(open);
  addMetaExtra(metaEl, data);
  const card = wrapResult(metaEl);

  data.items.forEach((item, i) => {
    const box = document.createElement("div");
    box.className = "item";
    const itemLabel = document.createElement("div");
    itemLabel.className = "item-label";
    itemLabel.textContent = item.kind === "video" ? t("Video") : (item.isCover ? t("Cover image") : t("Image"));
    box.appendChild(itemLabel);
    const ext = item.kind === "video" ? "mp4" : "jpg";
    const filename = opts.filePrefix + (data.items.length > 1 ? "_" + (i + 1) : "") + "." + ext;

    const frame = document.createElement("div");
    frame.className = "media-frame";
    const hint = document.createElement("div");
    hint.className = "frame-hint loading";
    hint.innerHTML = '<div class="spinner"></div><span>' + t("Loading preview…") + '</span>';
    frame.appendChild(hint);
    box.appendChild(frame);

    const row = document.createElement("div");
    row.className = "dl-row";

    const saveBtn = document.createElement("button");
    saveBtn.className = "dl-btn";
    saveBtn.disabled = true;
    saveBtn.textContent = t("Download");
    saveBtn.title = "Downloads straight to your device.";
    row.appendChild(saveBtn);

    const audioBtn = item.kind === "video" ? document.createElement("button") : null;
    if (audioBtn) {
      audioBtn.className = "dl-btn alt";
      audioBtn.disabled = true;
      audioBtn.textContent = t("Audio (MP3)");
      audioBtn.title = "Extracts audio as MP3.";
      row.appendChild(audioBtn);
    }
    box.appendChild(row);

    card.appendChild(box);

    frame.innerHTML = "";
    const isVideo = item.kind === "video";
    const media = document.createElement(isVideo ? "video" : "img");
    media.className = "media-el";
    media.referrerPolicy = "no-referrer";
    if (isVideo) {
      media.controls = true;
      media.playsInline = true;
      media.setAttribute("playsinline", "");
    } else {
      media.alt = item.isCover ? "Reel cover image" : "Instagram image";
    }

    const badge = document.createElement("span");
    badge.className = "media-badge hidden";
    if (isVideo) {
      media.addEventListener("loadedmetadata", () => {
        if (!media.videoWidth) return;
        badge.textContent = fmtDuration(media.duration) + " · " + media.videoWidth + "×" + media.videoHeight;
        badge.classList.remove("hidden");
      });
    } else {
      badge.textContent = item.isCover ? t("Cover image") : t("Photo");
      badge.classList.remove("hidden");
    }

    frame.appendChild(media);
    frame.appendChild(badge);
    frame.appendChild(hint);
    const dropHint = () => hint.remove();
    media.addEventListener(isVideo ? "loadeddata" : "load", dropHint, { once: true });

    if (isVideo && item.thumb) {
      const thumbPromise = prefetched.has(item.thumb)
        ? Promise.resolve(prefetched.get(item.thumb))
        : fetchBlob(item.thumb, 1);
      thumbPromise.then((b) => { media.poster = URL.createObjectURL(b); dropHint(); }).catch(() => {});
    }
    if (!isWorkerUrl(item.url)) {
      media.src = item.url;
    }

    const blobPromise = prefetched.has(item.url)
      ? Promise.resolve(prefetched.get(item.url))
      : fetchBlob(item.url);

    blobPromise.then(async (blob) => {
      const mb = (blob.size / 1048576).toFixed(1);
      const bytes = isVideo ? new Uint8Array(await blob.arrayBuffer()) : null;
      media.src = URL.createObjectURL(blob);
      dropHint();
      saveBtn.disabled = false;
      saveBtn.textContent = t("Download") + " (" + mb + " MB)";
      saveBtn.onclick = () => triggerSave(blob, filename);
      if (audioBtn) {
        audioBtn.disabled = false;
        audioBtn.onclick = async () => {
          audioBtn.disabled = true;
          audioBtn.textContent = t("Preparing audio…");
          if (!ffmpegReady) {
            spinnerCtn.classList.remove("hidden");
            spinnerText.textContent = t("Downloading audio converter (one-time)…");
          }
          try {
            const mp3 = await convertToMp3(bytes);
            spinnerCtn.classList.add("hidden");
            triggerSave(new Blob([mp3], { type: "audio/mpeg" }), filename.replace(/\.mp4$/, ".mp3"));
            audioBtn.textContent = t("MP3 saved ✓");
            setTimeout(() => { audioBtn.textContent = t("Audio (MP3)"); audioBtn.disabled = false; }, 4000);
          } catch (e) {
            spinnerCtn.classList.add("hidden");
            showError("Audio failed: " + e.message);
            audioBtn.textContent = t("Audio (MP3)");
            audioBtn.disabled = false;
          }
        };
      }
    }).catch(() => {
      if (isWorkerUrl(item.url)) {
        media.src = item.url;
      }
      const note = document.createElement("div");
      note.className = "frame-hint";
      note.textContent = t("Preview shown above. Media host is busy — use the Download button.");
      frame.appendChild(note);
      saveBtn.textContent = t("Download (busy)");
      if (audioBtn) {
        audioBtn.textContent = t("Audio (needs preview)");
      }
    });
  });

  resultCtn.appendChild(card);
  resultCtn.classList.remove("hidden");
  addHistory({ kind: opts.historyKind || "post", label: opts.historyLabel, input });
}

async function renderDp(username, input) {
  const profile = await fetchProfile(username);
  const pic = (Array.isArray(profile.image) && profile.image[0]) || profile.profile_pic_url_hd || profile.profile_pic_url;
  if (!pic) throw new Error("Couldn't find a profile picture for @" + username + ".");

  // Fetch profile image bytes before showing #result so any Worker /proxy verification finishes first.
  let blob = null;
  let blobUrl = null;
  blob = await fetchProfilePicBytes(pic);
  if (blob) blobUrl = URL.createObjectURL(blob);

  const who = document.createElement("span");
  who.className = "who";
  who.textContent = "Profile picture of @" + username;
  const open = document.createElement("a");
  open.className = "open";
  open.href = "https://www.instagram.com/" + encodeURIComponent(username) + "/";
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  open.textContent = t("Open profile ↗");
  const metaEl = metaBar(who);
  metaEl.querySelector(".row").appendChild(open);
  const card = wrapResult(metaEl);

  const details = document.createElement("div");
  details.className = "profile-info";
  const head = document.createElement("div");
  head.className = "profile-head";
  head.textContent = (profile.full_name || "@" + username) + (profile.is_verified ? " ✓" : "");
  details.appendChild(head);
  const stats = document.createElement("div");
  stats.className = "profile-stats";
  const statParts = [];
  if (profile.follower_count != null) statParts.push(profile.follower_count.toLocaleString() + " followers");
  if (profile.following_count != null) statParts.push(profile.following_count.toLocaleString() + " following");
  if (profile.post_count != null) statParts.push(profile.post_count.toLocaleString() + " posts");
  stats.textContent = statParts.join("  ·  ");
  details.appendChild(stats);
  if (profile.bio) {
    const bio = document.createElement("div");
    bio.className = "profile-bio";
    bio.textContent = profile.bio;
    details.appendChild(bio);
  }
  if (profile.external_url) {
    const ext = document.createElement("a");
    ext.className = "profile-link";
    ext.href = profile.external_url;
    ext.target = "_blank";
    ext.rel = "noopener noreferrer";
    ext.textContent = profile.external_url;
    details.appendChild(ext);
  }
  metaEl.appendChild(details);

  const box = document.createElement("div");
  box.className = "item";
  const frame = document.createElement("div");
  frame.className = "media-frame dp-avatar";
  box.appendChild(frame);
  const row = document.createElement("div");
  row.className = "dl-row";
  const btn = document.createElement("button");
  btn.className = "dl-btn";
  btn.disabled = true;
  btn.textContent = t("Preparing…");
  row.appendChild(btn);
  box.appendChild(row);
  card.appendChild(box);

  const im = document.createElement("img");
  im.src = blobUrl || pic;
  im.alt = "@" + username + " profile picture";
  frame.appendChild(im);
  const badge = document.createElement("span");
  badge.className = "media-badge";
  badge.textContent = "…";
  frame.appendChild(badge);

  resultCtn.appendChild(card);
  resultCtn.classList.remove("hidden");

  let nw = "?", nh = "?";
  let dims = null;
  if (blobUrl) {
    dims = await new Promise((res) => {
      const probe = new Image();
      probe.onload = () => res({ w: probe.naturalWidth, h: probe.naturalHeight });
      probe.onerror = () => res(null);
      probe.src = blobUrl;
    });
    if (dims) { nw = dims.w; nh = dims.h; }
  }
  badge.textContent = nw + "×" + nh + (dims ? " · original" : "");

  btn.disabled = false;
  if (blob) {
    btn.textContent = t("Download") + " (" + nw + "×" + nh + ")";
    btn.onclick = () => triggerSave(blob, username + "_profile_pic_" + nw + "x" + nh + ".jpg");
  } else {
    const note = document.createElement("div");
    note.className = "frame-hint";
    note.textContent = t("Preview blocked by Instagram. Use the button below to open the picture.");
    frame.appendChild(note);
    btn.textContent = t("Open profile pic");
    btn.onclick = () => window.open(pic, "_blank");
  }
  addHistory({ kind: "dp", label: "@" + username, input });
}

/* ---------------- main action ---------------- */

downloadBtn.addEventListener("click", async () => {
  const input = urlInput.value.trim();
  errorEl.classList.add("hidden");
  resultCtn.classList.add("hidden");
  resultCtn.innerHTML = "";

  const parsed = parseInput(input);
  if (parsed.kind === "unknown") {
    showError(t("Paste a full Instagram link (reel/post, story or highlight), a profile link, or a bare username."));
    return;
  }

  const detectedBefore = detectFeatureFromInput(input);
  if (detectedBefore) autoShiftFeatureTab(detectedBefore, true);

  const busyText = parsed.kind === "post" ? t("Resolving the post…")
    : parsed.kind === "highlight" ? t("Looking up the highlight…")
    : parsed.kind === "story" ? t("Looking up the story…")
    : "Looking up @" + parsed.username + "…";
  setBusy(true, busyText);
  try {
    if (parsed.kind === "post") {
      const data = await fetchMedia(input);
      const resolvedFeature = detectFeatureFromResolvedMedia(input, data);
      if (resolvedFeature) autoShiftFeatureTab(resolvedFeature, true);
      const isReelMedia = resolvedFeature === "reels" || resolvedFeature === "audio";
      await renderItems(data, {
        openUrl: "https://www.instagram.com/" + (isReelMedia ? "reel/" : "p/") + data.code + "/",
        label: data.items.length > 1 ? data.items.length + " " + t("media items") : t("1 media item"),
        filePrefix: "instagram_" + data.code,
        historyKind: "post",
        historyLabel: data.code,
      }, input);
    } else if (parsed.kind === "story" || parsed.kind === "highlight") {
      autoShiftFeatureTab(parsed.kind === "highlight" ? "highlights" : "story", true);
      const data = await fetchStoryHighlight(parsed.url);
      const id = parsed.kind === "highlight" ? ((parsed.url.match(/highlights\/(\d+)/) || [])[1] || "highlight") : "story";
      const label = (data.meta && data.meta.title)
        ? "Highlight · " + data.meta.title
        : (parsed.kind === "highlight" ? "Highlight" : t("Story")) + " · " + (data.items.length > 1 ? data.items.length + " " + t("media items") : t("1 media item"));
      await renderItems(data, {
        openUrl: parsed.url,
        label,
        filePrefix: parsed.kind === "highlight" ? "highlight_" + id : "story",
        authorUrl: null,
        historyKind: parsed.kind,
        historyLabel: parsed.kind === "highlight" ? "highlight " + id : "story",
      }, input);
    } else {
      autoShiftFeatureTab("dp", true);
      await renderDp(parsed.username, input);
    }
    scrollToResults();
  } catch (e) {
    showError(e && e.message ? e.message : String(e));
  } finally {
    setBusy(false);
  }
});

document.addEventListener("DOMContentLoaded", () => {
  if ("serviceWorker" in navigator && location.protocol.indexOf("http") === 0 && location.hostname.indexOf("perchance") === -1) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
});
urlInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") downloadBtn.click();
});
