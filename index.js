/**
 * 我的世界更新 · NovaLink Lumen Next 插件
 *
 * 主页右下角一张卡：最近三条官方更新，一行一条；点「全部」看完整目录，
 * 点任意一条用 Markdown 排版展开，正文里的截图交给启动器自己的图片查看器。
 *
 * 数据取自启动器同款的官方内容站（launchercontent.mojang.com），不经过第三方接口，
 * 也不碰账号、令牌与文件系统。所有外部交互都带超时与兜底：拉不到就显示上一次的缓存，
 * 一次失败只让这一块变灰，不会把宿主页面拖垮。
 */

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const CACHE_KEY = "nl.mcnews.feed.v1";

const SRC_PATCH = "https://launchercontent.mojang.com/v2/javaPatchNotes.json";
const SRC_NEWS = "https://launchercontent.mojang.com/v2/news.json";
const SRC_ROOT = "https://launchercontent.mojang.com";

/** 卡片上常驻几条；点开浮层最多列几条（再多也没人滑） */
const ROW_LIMIT = 3;
const LIST_LIMIT = 80;
/** 卡片自己多久回源一次；宿主每次重建主页都会顺手触发一次刷新 */
const REFRESH_MS = 15 * 60 * 1000;
/** 单次请求的上限：官方站偶尔慢，等到 9 秒还没给就先显示缓存 */
const FETCH_MS = 9000;
/** 正文的渲染上限：个别日志长到十几万字符，截断比卡死好 */
const ARTICLE_LIMIT = 160000;

const TYPE_WORD = {
  release: "正式版",
  snapshot: "快照",
  news: "新闻",
};

/* ------------------------------------------------------------------ *
 * 状态
 * ------------------------------------------------------------------ */

/** @type {PluginHost | null} */
let host = null;

/** @type {HTMLElement | null} 挂在 .home-more 里的那张卡 */
let card = null;
/** @type {HTMLElement | null} 挂在 #overlay 里的详情浮层 */
let layer = null;
/** @type {HTMLElement | null} 浮层里的滚动容器，翻页时只重画它 */
let sheetBody = null;

let disposed = false;
/** @type {number} */
let escTimer = 0;
/** @type {HTMLElement | null} 打开浮层前的焦点，关掉要还回去 */
let lastFocus = null;

/** 两份榜单：版本更新（有正文）与官方新闻（有配图与原文链接） */
const feed = {
  /** @type {Entry[]} */
  patch: [],
  /** @type {Entry[]} */
  news: [],
  at: 0,
  status: "empty",
  error: "",
  busy: false,
};

/** 浮层当前显示的东西 */
const view = {
  /** @type {"list" | "article"} */
  mode: "list",
  /** @type {"patch" | "news"} */
  kind: "patch",
  /** @type {Entry | null} */
  entry: null,
  /** @type {"idle" | "loading" | "ready" | "error"} */
  status: "idle",
  markdown: "",
  error: "",
};

/** 已经渲染过正文的条目，来回翻不用重新下载 */
const articles = new Map();

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * @param {PluginHost} pluginHost
 */
export async function init(pluginHost) {
  host = pluginHost;
  hydrate();

  return {
    hooks: {
      // 主页每次重建都会换掉整块 DOM，卡片跟着重挂一次，状态留在闭包里
      "app.startup": (_payload, next) => {
        remount();
        return next();
      },
      "app.routeChanged": (_payload, next) => {
        remount();
        return next();
      },
    },
    ui: {
      mount: {
        "home.afterCards": (anchor) => mountCard(anchor),
      },
    },
    dispose,
  };
}

function remount() {
  if (disposed) return;
  try {
    const home = document.querySelector(".home-more");
    if (home && !home.querySelector("[data-mcn-card]")) {
      mountCard(document.querySelector('[data-mount="home.afterCards"]'));
    }
  } catch (e) {
    report("mount", e);
  }
}

function dispose() {
  disposed = true;
  if (escTimer) window.clearTimeout(escTimer);
  escTimer = 0;
  // 卸载时宿主可能已经在拆窗口了，DOM 操作一律当成「尽力而为」，绝不能抛出去
  try {
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("click", onStealClick, true);
    document.querySelectorAll("[data-mcn-card]").forEach((node) => node.remove());
    document.querySelector('[data-mount="home.afterCards"]')?.classList.remove("plug-mounted");
    closeLayer(true);
  } catch {
    /* 窗口都关了，没什么可收拾的 */
  }
  card = null;
}

/* ------------------------------------------------------------------ *
 * 卡片：塞进主页 .home-more 的第二个格子里
 * ------------------------------------------------------------------ */

/**
 * 主页的「这一版改了什么」只占一栏，右边那格是空的，正好放更新。
 * 宿主会整块重画主页，所以这里每次都要从头建、并且先把旧节点清掉。
 *
 * @param {HTMLElement | null} anchor
 */
function mountCard(anchor) {
  if (disposed) return;
  try {
    document.querySelectorAll("[data-mcn-card]").forEach((node) => node.remove());

    const node = buildCard();
    const home = document.querySelector(".home-more");
    if (home) {
      // is-single 是「只有一栏」的开关，加了第二张卡就得把它关掉
      home.classList.remove("is-single");
      home.append(node);
    } else if (anchor instanceof HTMLElement) {
      // 兜底：主页结构变了也别把卡片弄丢，挂在锚点里一样能看
      anchor.append(node);
    } else {
      return;
    }
    card = node;
    paintCard();
    void refresh(false);
  } catch (e) {
    report("mount", e);
  }
}

function buildCard() {
  const node = element("article", "mcn-card");
  node.dataset.mcnCard = "1";

  const main = element("div", "mcn-main");

  const head = element("div", "mcn-head");
  const kicker = element("span", "mcn-kicker");
  kicker.append(element("span", "mcn-spark"));
  kicker.append(element("span", "mcn-kicker-t", "我的世界 · 官方更新"));
  const more = element("button", "mcn-all");
  more.type = "button";
  more.dataset.mcnAct = "list";
  more.textContent = "全部";
  head.append(kicker, more);

  const rows = element("div", "mcn-rows");
  rows.dataset.mcnRows = "1";

  const foot = element("div", "mcn-foot");
  foot.dataset.mcnFoot = "1";

  main.append(head, rows, foot);

  const shot = element("div", "mcn-shot");
  shot.dataset.mcnShot = "1";
  const shotImg = document.createElement("img");
  shotImg.alt = "";
  shotImg.loading = "lazy";
  shotImg.referrerPolicy = "no-referrer";
  shotImg.addEventListener("error", () => shot.classList.add("is-empty"));
  shot.append(shotImg);

  node.append(main, shot);
  node.addEventListener("click", onCardClick);
  return node;
}

function onCardClick(ev) {
  const target = ev.target instanceof Element ? ev.target.closest("[data-mcn-act]") : null;
  if (!(target instanceof HTMLElement)) return;
  const act = target.dataset.mcnAct;
  if (act === "list") {
    ev.preventDefault();
    openList("patch");
    return;
  }
  if (act === "open") {
    ev.preventDefault();
    const key = target.dataset.mcnKey ?? "";
    const entry = findEntry(key);
    if (entry) openArticle(entry);
  }
}

function paintCard() {
  const node = card && card.isConnected ? card : document.querySelector("[data-mcn-card]");
  if (!(node instanceof HTMLElement)) {
    remount();
    return;
  }
  card = node;

  const rows = node.querySelector("[data-mcn-rows]");
  if (rows instanceof HTMLElement) rows.replaceChildren(...cardRows());

  const foot = node.querySelector("[data-mcn-foot]");
  if (foot instanceof HTMLElement) {
    foot.replaceChildren(element("span", "mcn-foot-note", footNote()));
  }

  const shot = node.querySelector("[data-mcn-shot]");
  const latest = latestEntry();
  const cover = latest?.image ?? "";
  node.classList.toggle("no-shot", !cover);
  if (shot instanceof HTMLElement) {
    const img = shot.querySelector("img");
    if (img instanceof HTMLImageElement && cover) {
      if (img.getAttribute("src") !== cover) img.src = cover;
      img.alt = latest?.title ?? "";
      shot.classList.remove("is-empty");
    }
  }
}

function cardRows() {
  if (!hasData()) {
    if (feed.status === "error") {
      const box = element("div", "mcn-empty");
      box.append(element("b", "", "没能连上官方更新源"));
      box.append(element("span", "", "网络恢复后会自动再试一次。"));
      const retry = element("button", "mcn-retry");
      retry.type = "button";
      retry.textContent = "重新试试";
      retry.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void refresh(true);
      });
      box.append(retry);
      return [box];
    }
    return Array.from({ length: ROW_LIMIT }, (_, index) => skeletonRow(index));
  }

  return merged().slice(0, ROW_LIMIT).map(cardRow);
}

/**
 * 这一格只有三四百像素宽，横向排「类型 + 标题 + 日期」会把标题挤成六个字。
 * 所以标题独占一行拿满宽度，类型和日期缩成下面一行小字——三条加起来还刚好和左边那张卡齐平。
 */
function cardRow(entry) {
  const row = element("button", "mcn-row");
  row.type = "button";
  row.dataset.mcnAct = "open";
  row.dataset.mcnKey = entry.kind + ":" + entry.id;
  row.title = entry.title;

  const title = element("span", "mcn-row-t", entry.title);

  const meta = element("span", "mcn-row-m");
  const tag = element("em", "mcn-tag");
  tag.dataset.kind = entry.type;
  tag.textContent = TYPE_WORD[entry.type] ?? "更新";
  meta.append(tag);
  const day = shortDay(entry.date);
  if (day) meta.append(element("span", "mcn-dot"), element("span", "", day));

  row.append(title, meta);
  return row;
}

function skeletonRow(index) {
  const row = element("div", "mcn-row is-skel");
  row.style.setProperty("--mcn-skel-w", `${[92, 78, 64][index % 3]}%`);
  row.append(element("span", "mcn-skel mcn-skel-t"));
  row.append(element("span", "mcn-skel mcn-skel-m"));
  return row;
}

function footNote() {
  if (feed.status === "error" && !hasData()) return "网络没接上，稍后会自动再试";
  if (feed.status === "loading" && !hasData()) return "正在取官方更新…";
  if (feed.status === "stale") return `${relativeTime(feed.at)}的内容 · 暂时连不上官方源`;
  if (!feed.at) return "来自官方更新源";
  return `${relativeTime(feed.at)}同步 · 官方源`;
}

/* ------------------------------------------------------------------ *
 * 浮层：列表 + 正文
 * ------------------------------------------------------------------ */

function ensureLayer() {
  if (layer && layer.isConnected) return layer;
  // #overlay 是宿主所有浮层的家；插件在它关闭登录时会被清空，所以每次用之前都确认一下
  const hostLayer = document.getElementById("overlay");
  if (!hostLayer) return null;

  const node = element("div", "mcn-layer");
  node.dataset.mcnLayer = "1";

  const scrim = element("div", "mcn-scrim");
  scrim.dataset.mcnAct = "close";

  const sheet = element("section", "mcn-sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.setAttribute("aria-label", "我的世界官方更新");
  sheet.tabIndex = -1;

  sheet.innerHTML = `
    <header class="mcn-sheet-head">
      <div class="mcn-sheet-title"><h2 data-mcn-title>我的世界 · 官方更新</h2><p data-mcn-meta></p></div>
      <div class="mcn-sheet-tools">
        <button type="button" class="mcn-tool" data-mcn-act="back" hidden>返回列表</button>
        <button type="button" class="mcn-tool is-icon" data-mcn-act="close" aria-label="关闭">
          <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
        </button>
      </div>
    </header>
    <div class="mcn-sheet-body" data-mcn-body></div>
  `;

  node.append(scrim, sheet);
  node.addEventListener("click", onLayerClick);

  // #overlay 里的浮层按 z-index 排队：图片查看器是 70，这里用 64，正好被它盖住
  hostLayer.append(node);
  layer = node;
  sheetBody = sheet.querySelector("[data-mcn-body]");
  return layer;
}

async function openList(kind) {
  if (disposed) return;
  if (!ensureLayer()) return;
  view.mode = "list";
  view.kind = kind === "news" ? "news" : "patch";
  view.entry = null;
  view.status = "idle";
  view.error = "";
  paintLayer();
  showLayer();
  void refresh(false);
}

async function openArticle(entry) {
  if (disposed) return;
  if (!ensureLayer()) return;
  view.mode = "article";
  view.kind = entry.kind;
  view.entry = entry;
  view.status = "loading";
  view.markdown = "";
  view.error = "";
  paintLayer();
  showLayer();
  await loadArticle(entry);
}

function showLayer() {
  const node = ensureLayer();
  if (!node) return;
  lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  node.classList.remove("is-out");
  node.classList.add("is-in");
  document.addEventListener("keydown", onKey, true);
  const sheet = node.querySelector(".mcn-sheet");
  if (sheet instanceof HTMLElement) sheet.focus({ preventScroll: true });
  // 打开浮层时把宿主面板的滚动按住，免得滚轮滚到底以后带动背后整页
  document.documentElement.classList.add("mcn-lock");
}

function closeLayer(immediate = false) {
  document.removeEventListener("keydown", onKey, true);
  document.documentElement.classList.remove("mcn-lock");
  lastFocus?.focus?.({ preventScroll: true });
  lastFocus = null;

  const node = layer;
  layer = null;
  sheetBody = null;
  if (!node) return;
  if (immediate) {
    node.remove();
    return;
  }
  node.classList.add("is-out");
  node.classList.remove("is-in");
  if (escTimer) window.clearTimeout(escTimer);
  escTimer = window.setTimeout(() => {
    escTimer = 0;
    node.remove();
  }, 200);
}

function onKey(ev) {
  if (ev.key !== "Escape" || !layer) return;
  // 图片查看器盖在上面时，Esc 先关它：那里有自己的处理，这里让开路
  if (document.getElementById("viewer-layer")) return;
  ev.stopPropagation();
  closeLayer();
}

/**
 * 正文里的链接一律交给系统浏览器。
 * 让 <a> 按默认行为走，整个启动器窗口就跳到那个页面去了，界面上再没有回头的路。
 */
function followLink(raw) {
  const href = raw.trim();
  if (!href) return;
  if (href.startsWith("#")) {
    const id = href.slice(1);
    let spot = null;
    try {
      spot = sheetBody?.querySelector(`[id="${id.replace(/"/g, '\\"')}"]`) ?? null;
    } catch {
      spot = null;
    }
    if (spot instanceof HTMLElement) spot.scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  const target = resolveUrl(href);
  if (!target) return;
  void openExternal(target);
}

function onLayerClick(ev) {
  const source = ev.target instanceof Element ? ev.target : null;
  if (!source) return;

  // 正文里的链接（比如 MC-8959 这种问题单）先拦下来，交给浏览器
  const link = source.closest("a[href]");
  if (link instanceof HTMLAnchorElement) {
    ev.preventDefault();
    followLink(link.getAttribute("href") ?? "");
    return;
  }

  const target = source.closest("[data-mcn-act]");
  if (!(target instanceof HTMLElement)) return;
  const act = target.dataset.mcnAct ?? "";
  if (act === "close") {
    ev.preventDefault();
    closeLayer();
    return;
  }
  if (act === "back") {
    ev.preventDefault();
    openList(view.kind);
    return;
  }
  if (act === "tab") {
    ev.preventDefault();
    openList(/** @type {"patch" | "news"} */ (target.dataset.mcnTab ?? "patch"));
    return;
  }
  if (act === "open") {
    ev.preventDefault();
    const entry = findEntry(target.dataset.mcnKey ?? "");
    if (entry) void openArticle(entry);
    return;
  }
  if (act === "retry") {
    ev.preventDefault();
    if (view.mode === "article" && view.entry) void loadArticle(view.entry);
    else void refresh(true);
    return;
  }
  if (act === "site") {
    ev.preventDefault();
    const url = target.dataset.mcnUrl ?? "";
    if (url) void openExternal(url);
  }
}

function paintLayer() {
  const node = ensureLayer();
  if (!node || !sheetBody) return;

  const title = node.querySelector("[data-mcn-title]");
  const meta = node.querySelector("[data-mcn-meta]");
  const back = node.querySelector('[data-mcn-act="back"]');
  if (back instanceof HTMLElement) back.hidden = view.mode !== "article";

  if (view.mode === "list") {
    if (title instanceof HTMLElement) title.textContent = "我的世界 · 官方更新";
    if (meta instanceof HTMLElement) {
      const total = feed.patch.length + feed.news.length;
      if (total) meta.textContent = `版本更新 ${feed.patch.length} 条 · 官方新闻 ${feed.news.length} 条`;
      else meta.textContent = feed.status === "error" ? "没能连上官方更新源" : "正在取官方更新…";
    }
    sheetBody.replaceChildren(listView());
    sheetBody.scrollTop = 0;
    return;
  }

  const entry = view.entry;
  if (title instanceof HTMLElement) title.textContent = entry?.title ?? "更新详情";
  if (meta instanceof HTMLElement) meta.textContent = entry ? metaLine(entry) : "";
  sheetBody.replaceChildren(articleView());
  sheetBody.scrollTop = 0;
}

function listView() {
  const box = element("div", "mcn-listview");

  const tabs = element("div", "mcn-tabs");
  tabs.setAttribute("role", "tablist");
  for (const [kind, label, count] of [
    ["patch", "版本更新", feed.patch.length],
    ["news", "官方新闻", feed.news.length],
  ]) {
    const tab = element("button", "mcn-tab");
    tab.type = "button";
    tab.role = "tab";
    tab.dataset.mcnAct = "tab";
    tab.dataset.mcnTab = kind;
    if (view.kind === kind) tab.classList.add("is-on");
    tab.setAttribute("aria-selected", view.kind === kind ? "true" : "false");
    tab.append(element("span", "", label), element("em", "", String(count || "")));
    tabs.append(tab);
  }
  box.append(tabs);

  const items = listEntries().slice(0, LIST_LIMIT);
  if (!items.length) {
    box.append(listEmpty());
    return box;
  }

  const list = element("div", "mcn-list");
  for (const entry of items) list.append(listItem(entry));
  box.append(list);
  return box;
}

function listEmpty() {
  const box = element("div", "mcn-empty is-roomy");
  if (feed.status === "error") {
    box.append(element("b", "", "没能连上官方更新源"));
    box.append(element("span", "", "网络恢复后会自动再试，也可以现在就重试一次。"));
    const retry = element("button", "mcn-retry");
    retry.type = "button";
    retry.dataset.mcnAct = "retry";
    retry.textContent = "重试";
    box.append(retry);
  } else {
    box.append(element("b", "", "正在取官方更新"));
    box.append(element("span", "", "第一次打开会慢一点，取到以后就存在本地了。"));
    for (let index = 0; index < 3; index += 1) box.append(skeletonRow(index));
  }
  return box;
}

function listItem(entry) {
  const item = element("button", "mcn-item");
  item.type = "button";
  item.dataset.mcnAct = "open";
  item.dataset.mcnKey = entry.kind + ":" + entry.id;

  const top = element("div", "mcn-item-top");
  const tag = element("span", "mcn-tag");
  tag.dataset.kind = entry.type;
  tag.textContent = TYPE_WORD[entry.type] ?? "更新";
  top.append(tag);

  const meta = [entry.version, longDay(entry.date)].filter(Boolean);
  for (const text of meta) {
    top.append(element("span", "mcn-dot"));
    top.append(element("span", "mcn-item-date", text));
  }

  const title = element("span", "mcn-item-t", entry.title);
  const short = element("span", "mcn-item-s", firstLine(entry.short));
  item.append(top, title, short);
  return item;
}

function articleView() {
  const box = element("div", "mcn-article");

  if (view.status === "loading") {
    box.append(articleSkeleton());
    return box;
  }
  if (view.status === "error") {
    const fail = element("div", "mcn-fail");
    fail.append(element("b", "", "这篇正文没能打开"));
    fail.append(element("span", "", "可能是网络断了，也可能官方刚好在更新内容。"));
    const retry = element("button", "mcn-retry");
    retry.type = "button";
    retry.dataset.mcnAct = "retry";
    retry.textContent = "重试";
    fail.append(retry);
    box.append(fail);
    return box;
  }

  const entry = view.entry;
  const cover = entry?.image ?? "";
  const body = element("div", "res-desc-body mcn-doc");
  if (cover) {
    const figure = element("figure", "mcn-hero");
    const img = document.createElement("img");
    img.className = "md-img";
    img.src = cover;
    img.alt = entry?.title ?? "封面";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.dataset.act = "open-md-image";
    figure.append(img);
    body.append(figure);
  }
  const md = element("div", "md");
  md.innerHTML = renderMarkdown(view.markdown);
  // 正文里的链接一律交给系统浏览器：在启动器窗口里跳走就回不来了
  body.append(md);

  box.append(body);
  box.append(articleFooter(entry));
  return box;
}

function articleFooter(entry) {
  const foot = element("div", "mcn-sheet-foot");
  const note = element("span", "mcn-foot-note");
  if (entry?.kind === "patch") note.textContent = "内容来自官方版本更新日志";
  else if (entry?.kind === "news") note.textContent = "内容来自官方新闻";
  foot.append(note);

  const acts = element("div", "mcn-foot-acts");
  const link = entry?.kind === "news" ? entry.link : "";
  if (link) {
    const site = element("button", "mcn-btn");
    site.type = "button";
    site.dataset.mcnAct = "site";
    site.dataset.mcnUrl = link;
    site.textContent = "在官网读全文";
    acts.append(site);
  }
  foot.append(acts);
  return foot;
}

function articleSkeleton() {
  const box = element("div", "mcn-doc-skel");
  box.append(element("div", "mcn-skel-hero"));
  for (const width of ["96%", "88%", "92%", "72%", "94%", "60%"]) {
    const line = element("span", "mcn-skel-line");
    line.style.width = width;
    box.append(line);
  }
  return box;
}

/* ------------------------------------------------------------------ *
 * 正文：抓一次、转成 Markdown、再交给自己的渲染器
 * ------------------------------------------------------------------ */

async function loadArticle(entry) {
  const key = `${entry.kind}:${entry.id}`;
  const cached = articles.get(key);
  if (cached) {
    if (view.entry?.id !== entry.id) return;
    view.markdown = cached;
    view.status = "ready";
    paintLayer();
    return;
  }

  try {
    let markdown = "";
    if (entry.kind === "patch") {
      const data = await fetchJson(`${SRC_ROOT}/v2/${entry.contentPath}`);
      markdown = buildPatchMarkdown(entry, data);
    } else {
      markdown = buildNewsMarkdown(entry);
    }
    if (!markdown.trim()) throw new Error("正文是空的");
    articles.set(key, markdown);
    if (view.mode !== "article" || view.entry?.id !== entry.id) return;
    view.markdown = markdown;
    view.status = "ready";
  } catch (e) {
    if (view.mode !== "article" || view.entry?.id !== entry.id) return;
    view.status = "error";
    view.error = describe(e);
  }
  paintLayer();
}

function buildPatchMarkdown(entry, data) {
  const html = typeof data?.body === "string" ? data.body : "";
  const markdown = html.trim() ? htmlToMarkdown(html) : firstLine(entry.short);
  return clip(markdown, ARTICLE_LIMIT, "\n\n> 内容太长，后面省略了一部分。");
}

/**
 * 新闻只有摘要（详情在官网），标题、日期、入口都已经由浮层的头部和底部承担，
 * 正文里再重复一遍就是三重冗余，所以这里只把摘要拆成段。
 */
function buildNewsMarkdown(entry) {
  const paragraphs = String(entry.short ?? "")
    .split(/\n\s*\n/)
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!paragraphs.length) return "这条新闻的详细内容在官网，点下面的按钮就能读全文。";
  return paragraphs.join("\n\n");
}

function clip(text, limit, tail) {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + tail;
}

/* ------------------------------------------------------------------ *
 * HTML → Markdown：官方日志是手写的 HTML，标签经常不闭合，交给浏览器解析最稳
 * ------------------------------------------------------------------ */

const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "header", "footer", "aside", "main",
  "figure", "figcaption", "ul", "ol", "table", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "pre", "hr",
]);

function htmlToMarkdown(html) {
  const source = String(html ?? "");
  if (!source.trim()) return "";
  let root = null;
  try {
    const doc = new DOMParser().parseFromString(`<div id="mcn-body">${source}</div>`, "text/html");
    root = doc.getElementById("mcn-body");
  } catch {
    root = null;
  }
  // 解析不出来也别把原文弄丢：当纯文本兜着，至少能读
  if (!root) return source.replace(/<[^>]+>/g, " ");
  const blocks = [];
  blockWalk(root, blocks);
  return tidyBlocks(blocks);
}

function blockWalk(parent, blocks) {
  let buffer = "";
  const flush = () => {
    const text = buffer.replace(/\s+/g, " ").trim();
    if (text) blocks.push(text);
    buffer = "";
  };

  for (const node of parent.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      buffer += node.nodeValue ?? "";
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = node.nodeName.toLowerCase();
    if (BLOCK_TAGS.has(tag)) {
      flush();
      blocks.push(...blockOf(node, tag));
    } else {
      buffer += inlineOf(node);
    }
  }
  flush();
}

function blockOf(node, tag) {
  if (/^h[1-6]$/.test(tag)) {
    const level = Math.min(Number(tag[1]), 4);
    const text = inlineOf(node).replace(/\s+/g, " ").trim();
    if (!text) return [];
    return [`${"#".repeat(level)} ${text}`];
  }
  if (tag === "hr") return ["---"];
  if (tag === "pre") {
    const code = String(node.textContent ?? "").replace(/\s+$/, "");
    return code ? ["```\n" + code + "\n```"] : [];
  }
  if (tag === "ul" || tag === "ol") return listLines(node, tag === "ol", 0);
  if (tag === "blockquote") {
    const inner = [];
    blockWalk(node, inner);
    const text = tidyBlocks(inner);
    if (!text) return [];
    return [text.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")).join("\n")];
  }
  if (tag === "table") return tableLines(node);
  const inner = [];
  blockWalk(node, inner);
  return inner;
}

function listLines(node, ordered, depth) {
  const pad = "  ".repeat(depth);
  const lines = [];
  let index = 0;
  for (const item of node.children) {
    if (item.nodeName.toLowerCase() !== "li") continue;
    index += 1;
    const own = inlineOf(item, true).replace(/\s+/g, " ").trim();
    lines.push(`${pad}${ordered ? `${index}.` : "-"} ${own}`.trimEnd());
    for (const child of item.children) {
      const tag = child.nodeName.toLowerCase();
      if (tag === "ul" || tag === "ol") lines.push(...listLines(child, tag === "ol", depth + 1));
    }
  }
  return lines;
}

function tableLines(node) {
  const rows = [];
  for (const tr of node.querySelectorAll("tr")) {
    const cells = [...tr.children].map((cell) => inlineOf(cell).replace(/\s+/g, " ").trim());
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return [];
  const header = rows[0];
  const out = [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
  for (const row of rows.slice(1)) out.push(`| ${row.join(" | ")} |`);
  return out;
}

/** 行内内容：把 b/i/code/a/img 折成等价的 Markdown 记号 */
function inlineOf(node, skipLists = false) {
  let out = "";
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.nodeValue ?? "";
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = child.nodeName.toLowerCase();
    if (skipLists && (tag === "ul" || tag === "ol")) continue;
    if (BLOCK_TAGS.has(tag) && !skipLists) {
      const blocks = [];
      blockWalk(child, blocks);
      out += ` ${tidyBlocks(blocks)} `;
      continue;
    }
    switch (tag) {
      case "br":
        out += "\n";
        break;
      case "b":
      case "strong": {
        const text = inlineOf(child).replace(/\s+/g, " ").trim();
        if (text) out += `**${text}**`;
        break;
      }
      case "i":
      case "em": {
        const text = inlineOf(child).replace(/\s+/g, " ").trim();
        if (text) out += `*${text}*`;
        break;
      }
      case "code":
        out += codeSpan(child.textContent ?? "");
        break;
      case "a":
        out += linkMarkdown(child);
        break;
      case "img":
        out += imageMarkdown(child);
        break;
      default:
        out += inlineOf(child, skipLists);
    }
  }
  return out;
}

function codeSpan(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const fence = flat.includes("`") ? "``" : "`";
  return `${fence}${flat}${fence}`;
}

function linkMarkdown(node) {
  const href = resolveUrl(node.getAttribute("href"));
  const label = inlineOf(node).replace(/\s+/g, " ").trim() || href;
  if (!href) return label;
  return `[${label}](${href})`;
}

function imageMarkdown(node) {
  const src = resolveImage(node.getAttribute("src"));
  if (!src) return "";
  const alt = (node.getAttribute("alt") ?? "").replace(/\s+/g, " ").trim() || "截图";
  return `\n\n![${alt}](${src})\n\n`;
}

function tidyBlocks(blocks) {
  return blocks
    .map((block) => String(block).replace(/[ \t]+\n/g, "\n").trim())
    .filter(Boolean)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\*\*\s*\*\*/g, "")
    .trim();
}

/* ------------------------------------------------------------------ *
 * Markdown → HTML：宿主那套 .md 排版直接能用，所以这里只产结构
 * ------------------------------------------------------------------ */

function renderMarkdown(source) {
  const md = String(source ?? "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  const lines = md.split("\n");
  const out = [];
  let at = 0;

  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) {
      at += 1;
      continue;
    }

    if (/^\s*```/.test(line)) {
      at += 1;
      const code = [];
      while (at < lines.length && !/^\s*```/.test(lines[at])) {
        code.push(lines[at]);
        at += 1;
      }
      at += 1;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      at += 1;
      continue;
    }

    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push("<hr>");
      at += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body = [];
      while (at < lines.length) {
        const match = /^\s*>\s?(.*)$/.exec(lines[at]);
        if (!match) break;
        body.push(match[1]);
        at += 1;
      }
      const inner = body
        .filter((text) => text.trim())
        .map((text) => `<p>${inlineMarkdown(text)}</p>`)
        .join("");
      out.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const list = parseList(lines, at);
      if (list.html) out.push(list.html);
      at = Math.max(list.next, at + 1);
      continue;
    }

    if (line.includes("|") && at + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[at + 1])) {
      const head = splitRow(line);
      at += 2;
      const rows = [];
      while (at < lines.length && lines[at].includes("|") && lines[at].trim()) {
        rows.push(splitRow(lines[at]));
        at += 1;
      }
      const thead = head.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join("");
      const tbody = rows
        .map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join("")}</tr>`)
        .join("");
      out.push(`<div class="md-table"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }

    const image = /^!\[([^\]]*)\]\(\s*([^)\s]+)\s*\)$/.exec(line.trim());
    if (image) {
      const src = resolveImage(image[2]);
      if (src) out.push(imageHtml(src, image[1] || "截图"));
      at += 1;
      continue;
    }

    const paragraph = [];
    while (at < lines.length) {
      const current = lines[at];
      if (!current.trim()) break;
      if (/^(#{1,6})\s|^\s*```|^\s*>|^\s*(?:[-*+]|\d+[.)])\s|^\s{0,3}(?:-{3,}|\*{3,})\s*$/.test(current)) break;
      if (/^!\[[^\]]*\]\(\s*[^)\s]+\s*\)$/.test(current.trim())) break;
      paragraph.push(current);
      at += 1;
    }
    if (paragraph.length) {
      out.push(`<p>${paragraph.map((text) => inlineMarkdown(text)).join("<br>")}</p>`);
    } else {
      at += 1;
    }
  }

  return out.join("\n");
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
}

function parseList(lines, start) {
  const head = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[start]);
  if (!head) return { html: "", next: start };
  const ordered = /\d/.test(head[2]);
  const baseIndent = head[1].replace(/\t/g, "    ").length;
  const items = [];
  let current = null;
  let at = start;

  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) {
      const next = lines[at + 1] ?? "";
      if (current && /^[ \t]*(?:[-*+]|\d+[.)])\s+/.test(next)) {
        at += 1;
        continue;
      }
      break;
    }
    const item = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!item) {
      // 列表项里的续行：缩进了就并进上一项
      if (current && /^[ \t]{2,}\S/.test(line)) {
        current.text += " " + line.trim();
        at += 1;
        continue;
      }
      break;
    }
    const indent = item[1].replace(/\t/g, "    ").length;
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      const sub = parseList(lines, at);
      if (current && sub.html) current.children.push(sub.html);
      at = Math.max(sub.next, at + 1);
      continue;
    }
    current = { text: item[3], children: [] };
    items.push(current);
    at += 1;
  }

  const tag = ordered ? "ol" : "ul";
  const html =
    `<${tag}>` +
    items.map((item) => `<li>${inlineMarkdown(item.text)}${item.children.join("")}</li>`).join("") +
    `</${tag}>`;
  return { html: items.length ? html : "", next: at };
}

function inlineMarkdown(text) {
  const stash = [];
  const keep = (html) => {
    stash.push(html);
    return `\u0001${stash.length - 1}\u0001`;
  };

  let out = escapeHtml(text);
  out = out.replace(/`([^`\n]+)`/g, (_match, code) => keep(`<code>${code}</code>`));
  out = out.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)\s*\)/g, (match, alt, src) => {
    const url = resolveImage(src);
    return url ? keep(imageHtml(url, alt || "截图")) : match;
  });
  out = out.replace(/\[([^\]]+)\]\(\s*([^)\s]+)\s*\)/g, (match, label, href) => {
    const url = resolveUrl(href);
    if (!url) return label;
    return keep(`<a href="${escapeHtml(url)}" rel="noreferrer noopener">${label}</a>`);
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  out = out.replace(/\u0001(\d+)\u0001/g, (_match, index) => stash[Number(index)] ?? "");
  return out;
}

function imageHtml(src, alt) {
  return `<img class="md-img" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy" referrerpolicy="no-referrer" data-act="open-md-image">`;
}

/* ------------------------------------------------------------------ *
 * 数据
 * ------------------------------------------------------------------ */

/**
 * @typedef {{ kind: "patch" | "news", id: string, title: string, version: string,
 *   type: "release" | "snapshot" | "news", date: string, image: string,
 *   contentPath: string, short: string, link: string, category: string }} Entry
 */

function readPatchFeed(payload) {
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  return entries
    .map((raw) => ({
      kind: /** @type {const} */ ("patch"),
      id: String(raw?.id ?? ""),
      title: String(raw?.title ?? "").trim(),
      version: String(raw?.version ?? ""),
      type: raw?.type === "release" ? "release" : "snapshot",
      date: String(raw?.date ?? ""),
      image: resolveImage(raw?.image?.url),
      contentPath: String(raw?.contentPath ?? ""),
      short: String(raw?.shortText ?? ""),
      link: "",
      category: "Java 版",
    }))
    .filter((entry) => entry.id && entry.title && entry.contentPath);
}

function readNewsFeed(payload) {
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  return entries
    .map((raw) => ({
      kind: /** @type {const} */ ("news"),
      id: String(raw?.id ?? ""),
      title: String(raw?.title ?? "").trim(),
      version: "",
      type: "news",
      date: String(raw?.date ?? ""),
      image: resolveImage(raw?.newsPageImage?.url ?? raw?.playPageImage?.url),
      contentPath: "",
      short: String(raw?.text ?? ""),
      link: resolveUrl(raw?.readMoreLink),
      category: String(raw?.category ?? ""),
    }))
    .filter((entry) => entry.id && entry.title);
}

async function refresh(force) {
  if (disposed || feed.busy) return;
  const warm = hasData();
  if (!force && warm && Date.now() - feed.at < REFRESH_MS) return;

  feed.busy = true;
  if (!warm) {
    feed.status = "loading";
    paintCard();
    if (layer && view.mode === "list") paintLayer();
  }

  try {
    const [patchResult, newsResult] = await Promise.allSettled([
      fetchJson(SRC_PATCH).then(readPatchFeed),
      fetchJson(SRC_NEWS).then(readNewsFeed),
    ]);

    let changed = false;
    if (patchResult.status === "fulfilled" && patchResult.value.length) {
      feed.patch = patchResult.value;
      changed = true;
    }
    if (newsResult.status === "fulfilled" && newsResult.value.length) {
      feed.news = newsResult.value;
      changed = true;
    }

    if (changed) {
      feed.status = "ready";
      feed.error = "";
      feed.at = Date.now();
      persist();
    } else if (hasData()) {
      // 手里还有上一次的内容：继续显示，但绝不动同步时间，免得看起来像刚取到
      feed.status = "stale";
      feed.error = describe(
        patchResult.status === "rejected" ? patchResult.reason : newsResult.status === "rejected" ? newsResult.reason : new Error("官方更新源没有返回内容"),
      );
    } else {
      feed.status = "error";
      feed.error = describe(
        patchResult.status === "rejected" ? patchResult.reason : newsResult.status === "rejected" ? newsResult.reason : new Error("官方更新源没有返回内容"),
      );
    }
  } catch (e) {
    feed.status = hasData() ? "stale" : "error";
    feed.error = describe(e);
  } finally {
    feed.busy = false;
    paintCard();
    if (layer && view.mode === "list") paintLayer();
  }
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FETCH_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error(`官方站返回了 ${response.status}`);
    return await response.json();
  } finally {
    window.clearTimeout(timer);
  }
}

function merged() {
  const all = [...feed.patch, ...feed.news];
  all.sort((a, b) => timeOf(b.date) - timeOf(a.date));
  return all;
}

function listEntries() {
  return view.kind === "news" ? feed.news : feed.patch;
}

function latestEntry() {
  return merged()[0] ?? null;
}

function hasData() {
  return feed.patch.length + feed.news.length > 0;
}

function findEntry(key) {
  const [kind, ...rest] = String(key).split(":");
  const id = rest.join(":");
  return [...feed.patch, ...feed.news].find((entry) => entry.kind === kind && entry.id === id) ?? null;
}

function hydrate() {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const patch = Array.isArray(saved?.patch) ? saved.patch.filter(isEntry) : [];
    const news = Array.isArray(saved?.news) ? saved.news.filter(isEntry) : [];
    if (!patch.length && !news.length) return;
    feed.patch = patch;
    feed.news = news;
    feed.at = Number(saved?.at) || 0;
    feed.status = "ready";
  } catch {
    /* 缓存坏了就当没有，下一次请求会补上 */
  }
}

function persist() {
  try {
    window.localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        at: feed.at,
        patch: feed.patch.slice(0, 40),
        news: feed.news.slice(0, 40),
      }),
    );
  } catch {
    /* 存不下就算了：界面照常，下次打开只是要重新取一遍 */
  }
}

function isEntry(value) {
  return !!value && typeof value === "object" && typeof value.id === "string" && typeof value.title === "string";
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function resolveUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("/")) return SRC_ROOT + raw;
  return "";
}

function resolveImage(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const url = resolveUrl(raw);
  if (url) return url;
  return /^data:image\//i.test(raw) ? raw : "";
}

function timeOf(value) {
  const raw = String(value ?? "");
  if (!raw) return 0;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : new Date(raw);
  return Number.isNaN(at.getTime()) ? 0 : at.getTime();
}

function shortDay(value) {
  const at = timeOf(value);
  if (!at) return "";
  const date = new Date(at);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function longDay(value) {
  const at = timeOf(value);
  if (!at) return "";
  const date = new Date(at);
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function relativeTime(value) {
  const gap = Date.now() - Number(value || 0);
  if (!value || gap < 0) return "刚刚";
  const minutes = Math.floor(gap / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function firstLine(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 150 ? `${text.slice(0, 150)}…` : text;
}

function metaLine(entry) {
  const parts = [TYPE_WORD[entry.type] ?? "更新"];
  if (entry.version) parts.push(entry.version);
  const day = longDay(entry.date);
  if (day) parts.push(day);
  if (entry.category && entry.kind === "news") parts.push(entry.category);
  return parts.join(" · ");
}

/**
 * 打开外部链接：桌面端交给启动器自己（和点官网链接走同一条路），
 * 浏览器里退到新标签页，都不行就把地址复制给用户，绝不把窗口导航出去。
 */
async function openExternal(url) {
  const target = resolveUrl(url);
  if (!target) return;
  try {
    const tauri = /** @type {any} */ (window).__TAURI__;
    if (tauri?.core?.invoke) {
      await tauri.core.invoke("lumen_open_web", { url: target });
      return;
    }
  } catch {
    /* 不是桌面端，或者这次没打开：接着退 */
  }
  try {
    const opened = window.open(target, "_blank", "noopener,noreferrer");
    if (opened) return;
  } catch {
    /* 弹出被拦，复制地址兜底 */
  }
  try {
    await navigator.clipboard.writeText(target);
    notify("链接已经复制，粘贴到浏览器就能打开");
  } catch {
    notify("这个链接没能打开，稍后再试一次");
  }
}

function notify(text) {
  try {
    void host?.invoke?.("toast", { text })?.catch?.(() => {});
  } catch {
    /* 提示发不出去不影响正文 */
  }
}

function describe(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? "未知错误");
}

function report(kind, error) {
  // 挂载出错在宿主那里会被判定为插件故障（禁用 + 重启），所以这里只记日志、自己降级
  try {
    host?.log?.(`[${kind}] ${describe(error)}`);
  } catch {
    /* 日志也失败就真的没地方说了 */
  }
}
