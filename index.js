/* global window, document */
/**
 * 思源笔记插件：块发布（Block Publish）
 *
 * 在块标菜单 / 文档标题图标菜单里点「发布动态…」，把块（含子块，文档块同理）作为短动态
 * 发布到微博、即刻。
 *
 * 三条技术主线，代码都在本文件末尾的 BUNDLED_MODULES 区块里：
 *   · 内容采集与清洗  lib/collect.js   kramdown → 纯文本 + 图片清单
 *   · 登录态与请求     lib/shell.js     常驻隐藏 webview，所有请求在站内页面上下文执行
 *   · 平台适配         lib/weibo.js / lib/jike.js
 *
 * 这些模块内联在同一个入口文件里，运行期不读文件、不拼源码（思源注入给插件的 require
 * 不解析插件的相对路径），各端加载路径一致。要改哪块逻辑，直接改本文件里对应的工厂函数。
 */

const {Plugin, showMessage, Setting} = require("siyuan");

const moduleCache = new Map();

/** 把 "./x"、"../x" 解析成相对插件根目录的路径 */
const resolveModulePath = (basePath, request) => {
    const parts = basePath.split("/").slice(0, -1);
    request.split("/").forEach((part) => {
        if (!part || part === ".") {
            return;
        }
        if (part === "..") {
            parts.pop();
        } else {
            parts.push(part);
        }
    });
    return parts.join("/");
};

/* <bundled-modules> */
const BUNDLED_MODULES = {
    "lib/collect.js": function (require, module, exports) {
/* global window */
/**
 * 块分享（Block Share）—— 内容采集
 *
 * 职责只有三件：把选中的块去重成 ID 列表、交给 render/ 解析成 IR、对外暴露一个
 * render(options) 让面板按需渲染（切换平台 / 开关 emoji 都要重新出文本）。
 *
 * 清洗规则不在这里了 —— 全部收进 render/：parse-dom（DOM→IR）、text（IR→文本）、
 * caps（平台差异）、fit（超长裁剪）。
 */

const {fetchSyncPost} = require("siyuan");
const {t} = require("./i18n.js");
const {parseBlocks} = require("./render/parse-dom.js");
const {renderBlocks} = require("./render/text.js");
const {fit} = require("./render/fit.js");
const {capsOf} = require("./render/caps.js");

/** 思源块 ID */
const BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/;

/**
 * 标题块 -> 这一节的块 ID 列表：标题本身 + 它下面直到「同级或更高级标题」之前的所有块。
 *
 * 走内核接口而不是 DOM 兄弟节点：DOM 只能覆盖块菜单入口，而且标题被超级块包住、
 * 或多个块在同一容器里时兄弟关系并不可靠。这里用 parent_id + getChildBlocks，
 * 与文档真实结构一致，两个入口（块菜单 / 文档标题图标）共用同一套逻辑。
 */
const sectionIdsOf = async (id) => {
    const response = await fetchSyncPost("/api/query/sql", {
        stmt: "SELECT parent_id, type, subtype FROM blocks WHERE id = '" + id + "'",
    });
    const row = (response && response.data && response.data[0]) || null;
    if (!row || row.type !== "h") {
        return [id];
    }
    const level = Number(String(row.subtype || "").replace("h", "")) || 0;
    const children = await fetchSyncPost("/api/block/getChildBlocks", {id: row.parent_id});
    const blocks = ((children && children.data) || []).filter((child) => child && child.type);
    const start = blocks.findIndex((child) => child.id === id);
    if (start < 0) {
        return [id];
    }
    const ids = [id];
    for (let i = start + 1; i < blocks.length; i += 1) {
        const child = blocks[i];
        if (child.type === "h") {
            const childLevel = Number(String(child.subType || "").replace("h", "")) || 0;
            // 同级或更高级标题 = 下一节的开始
            if (childLevel && childLevel <= level) {
                break;
            }
        }
        ids.push(child.id);
    }
    return ids;
};

/**
 * 多选块去重：选中父块时其子块也会一起被选中，这里剔除「祖先已在选中集合里」的块，
 * 否则同一段内容会出现两遍。
 *
 * 入参既可以是块 DOM 元素（块菜单），也可以直接是块 ID（文档标题图标）。
 */
const normalizeIds = (inputs) => {
    const items = [];
    (inputs || []).forEach((input) => {
        if (typeof input === "string") {
            if (BLOCK_ID_RE.test(input)) {
                items.push({id: input, element: null});
            }
            return;
        }
        if (!input || !input.getAttribute) {
            return;
        }
        const id = input.getAttribute("data-node-id");
        if (id && BLOCK_ID_RE.test(id)) {
            items.push({id, element: input});
        }
    });
    // 去重并剔除「祖先已在选中集合里」的块，避免同一段内容出现两遍
    const seen = new Set();
    const unique = items.filter((item) => {
        if (seen.has(item.id)) {
            return false;
        }
        seen.add(item.id);
        return true;
    });
    const selected = new Set(unique.map((item) => item.id));
    return unique.filter(({element}) => {
        if (!element) {
            return true;
        }
        let parent = element.parentElement;
        while (parent) {
            const parentId = parent.getAttribute ? parent.getAttribute("data-node-id") : "";
            if (parentId && selected.has(parentId)) {
                return false;
            }
            parent = parent.parentElement;
        }
        return true;
    });
};

const dedupeImages = (images) => {
    const seen = new Set();
    return (images || []).filter((image) => {
        if (seen.has(image.path)) {
            return false;
        }
        seen.add(image.path);
        return true;
    });
};

/**
 * 采集入口。
 *
 * @param elements 菜单事件里的 blockElements（DOM 元素数组），或块 ID 数组
 * @returns {{render: Function, images: Array, tags: Array, stats: Object, title: string, docId: string}}
 */
const collect = async (elements) => {
    const picked = normalizeIds(elements);
    if (!picked.length) {
        throw new Error(t("collectEmpty", "没有可分享的块"));
    }

    // 标题块展开成整节；多个标题重叠的部分按首次出现顺序去重
    const ids = [];
    const seen = new Set();
    for (const item of picked) {
        const section = await sectionIdsOf(item.id);
        section.forEach((id) => {
            if (!seen.has(id)) {
                seen.add(id);
                ids.push(id);
            }
        });
    }

    const parsed = await parseBlocks(ids);
    const blocks = parsed.blocks.slice();
    // 文档块：文档标题本身是 h1，分享整篇时作为标题行带出去
    if (parsed.title) {
        blocks.unshift({type: "heading", level: 1, inlines: [{type: "text", value: parsed.title}]});
    }
    const images = dedupeImages(parsed.images);

    /**
     * 按平台/排版渲染。
     * @param options {platform?: "weibo"|"jike", emoji?: boolean}
     * @returns {{text: string, trimmed: boolean, removed: number, total: number}}
     */
    const render = (options = {}) => {
        const caps = capsOf(options.platform);
        const parts = renderBlocks(blocks, caps, {
            emoji: options.emoji !== false,
            refTags: !!options.refTags,
            // 面板里可能删掉图片，所以允许调用方覆盖「是否带图」
            hasImage: options.hasImage === undefined ? images.length > 0 : !!options.hasImage,
        });
        return fit(parts, caps.limit);
    };

    return {render, images, tags: parsed.tags, stats: parsed.stats, title: parsed.title, docId: parsed.docId};
};

/** 读资产文件为 data URL（微博/即刻上传时在站内页面里转成 Blob） */
const readAssetDataUrl = async (assetPath) => {
    // assets/x.png -> /data/assets/x.png
    const kernelPath = "/data/" + assetPath.replace(/^\/+/, "");
    const system = window.siyuan && window.siyuan.config && window.siyuan.config.system;
    const workspaceDir = (system && system.workspaceDir) || "";

    // 桌面端优先走文件系统，省掉一次 HTTP 往返，也不受 API token 影响。
    if (typeof window.require === "function" && workspaceDir) {
        try {
            const fs = window.require("fs");
            const path = window.require("path");
            const full = path.join(workspaceDir, "data", assetPath);
            const buffer = fs.readFileSync(full);
            return "data:" + guessMime(assetPath) + ";base64," + buffer.toString("base64");
        } catch (error) {
            console.warn("[block-share] 读取资产失败，改用内核接口", assetPath, error);
        }
    }

    const token = (window.siyuan && window.siyuan.config && window.siyuan.config.api &&
        window.siyuan.config.api.token) || "";
    const response = await fetch("/api/file/getFile", {
        method: "POST",
        headers: token ? {"Authorization": "Token " + token} : {},
        body: JSON.stringify({path: kernelPath}),
    });
    if (!response.ok) {
        throw new Error(t("collectReadImageFailed", "读取图片失败：{name}", {name: assetPath}));
    }
    const blob = await response.blob();
    return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error(t("collectEncodeFailed", "图片转码失败：{name}", {name: assetPath})));
        reader.readAsDataURL(blob);
    });
};

const guessMime = (assetPath) => {
    const ext = String(assetPath).split(".").pop().toLowerCase();
    const map = {png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp"};
    return map[ext] || "image/png";
};

module.exports = {collect, readAssetDataUrl};
    },
    "lib/creds.js": function (require, module, exports) {
/**
 * 块发布 —— 登录态凭据
 *
 * 桌面端登录后把凭据导出到插件配置，配置随思源同步一起走到其他端，
 * 移动端据此直接发请求（走内核转发），不需要 webview、不需要再登录。
 *
 * 存的内容：
 *   weibo  {cookie: "SUB=...; SUBP=...; XSRF-TOKEN=...", at}
 *   jike   {token: "JK_ACCESS_TOKEN", deviceId: "JK_DEVICE_ID", at}
 */

const KEY = "creds";

/** 由 index.js 注入：read 返回整个插件配置，write 做浅合并后落盘 */
let store = {read: () => ({}), write: () => {}};

const setStore = (impl) => {
    if (impl && typeof impl.read === "function" && typeof impl.write === "function") {
        store = impl;
    }
};

const all = () => {
    const value = store.read ? store.read()[KEY] : null;
    return value && typeof value === "object" ? value : {};
};

/** 取某平台的凭据，没有则返回 null */
const get = (platform) => all()[platform] || null;

/** 写某平台的凭据，自动带上导出时间 */
const set = (platform, value) => {
    if (!platform || !value) {
        return;
    }
    const next = Object.assign({}, all());
    next[platform] = Object.assign({}, value, {at: Date.now()});
    store.write({[KEY]: next});
};

/** 凭据失效时清掉，避免继续拿过期的头去请求 */
const drop = (platform) => {
    const next = Object.assign({}, all());
    if (!next[platform]) {
        return;
    }
    delete next[platform];
    store.write({[KEY]: next});
};

module.exports = {setStore, get, set, drop, all};
    },
    "lib/i18n.js": function (require, module, exports) {
/**
 * 块发布 —— 模块级文案
 *
 * lib 下的模块在运行期拿不到插件实例，词条由 index.js 在 onload 时注入；
 * 缺词条时回退调用处写的中文原句，保证未注入也不会出现空白或串台。
 */

let dict = {};

const setI18n = (impl) => {
    dict = (impl && typeof impl === "object") ? impl : {};
};

/**
 * 取文案并替换 {name} 占位符。
 *
 * @param key      i18n 词条键
 * @param fallback 缺词条时的中文原句
 * @param values   占位符取值
 */
const t = (key, fallback, values) => {
    const template = dict[key] || fallback;
    return String(template).replace(/\{(\w+)\}/g, (match, name) =>
        (values && values[name] != null ? values[name] : match));
};

module.exports = {setI18n, t};
    },
    "lib/jike.js": function (require, module, exports) {
/* global window, document, localStorage */
/**
 * 块分享（Block Share）—— 即刻适配器
 *
 * 接口来源：从即刻网页版前端产物里扒出来的真实调用（不再是 GraphQL）。
 *   baseURL  https://api.ruguoapp.com
 *   path     /1.0/originalPosts/create
 *   header   x-jike-access-token（token 取自 localStorage 的 JK_ACCESS_TOKEN）
 *   body     {content, pictureKeys: [], syncToPersonalUpdate: true}
 *
 * 注意：即刻限制「动态不能同时带图片和链接」，当前只发纯文字。
 */

const shell = require("./shell.js");
const creds = require("./creds.js");
const net = require("./net.js");
const multipart = require("./multipart.js");
const {t} = require("./i18n.js");

const SITE = "https://web.okjike.com";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/142.0.0.0 Safari/537.36";
/** 直接进登录页，少一次首页跳转 */
const LOGIN_URL = "https://web.okjike.com/login";
const API_CREATE = "https://api.ruguoapp.com/1.0/originalPosts/create";
/**
 * 图片上传：从即刻前端产物里读出来的真实调用
 *
 *   GET  https://upload.ruguoapp.com/token?bucket=jike   → {data: {uptoken}}
 *   POST https://upload.qiniup.com                       → multipart(token, file) → {key, hash}
 *
 * 注意三点（之前全猜错了）：
 *   · 换令牌是 GET + query，不是 POST + body；
 *   · 字段名是 uptoken，不是 token；
 *   · 不需要自己生成 key，七牛直传后返回的 key 才是 pictureKey。
 */
const TOKEN_URL = "https://upload.ruguoapp.com/token?bucket=jike&uploadType=PIC";
const QINIU_UPLOAD_URL = "https://upload.qiniup.com/";
const MAX_LENGTH = 2000;

/** 登录态自查：网页版把 access token 放在 localStorage */
const PROBE = `
    return !!(localStorage.getItem("JK_ACCESS_TOKEN") || localStorage.getItem("JK_REFRESH_TOKEN"));
`;

const ensureReady = async () => {
    await shell.ensure("jike", SITE);
};

const isLoggedIn = async () => {
    if (!shell.supported()) {
        return !!((creds.get("jike") || {}).token);
    }
    await ensureReady();
    return shell.isLoggedIn("jike", PROBE);
};

/** 清掉本地残留的旧 token：否则登录窗的 probe 只查「存在」会立刻误判已登录 */
const CLEAR_TOKENS = `
    localStorage.removeItem("JK_ACCESS_TOKEN");
    localStorage.removeItem("JK_REFRESH_TOKEN");
    return true;
`;

const login = async () => {
    if (!shell.supported()) {
        throw new Error(t("jikeLoginUnsupported", "当前端无法登录即刻（浏览器 / Docker 端没有 Electron 会话）：请先在桌面端登录一次，登录态会随思源同步过来"));
    }
    try {
        await ensureReady();
        await shell.run("jike", CLEAR_TOKENS, 8000);
    } catch (error) {
        console.warn("[block-share] 清理即刻旧登录态失败", error);
    }
    const ok = await shell.openLogin({
        platform: "jike",
        url: LOGIN_URL,
        probe: PROBE,
        prepare: CLEAR_TOKENS,
        title: t("jikeLoginTitle", "登录即刻（App 扫码）"),
    });
    if (ok) {
        await ensureReady();
        await syncCreds();
    }
    return ok;
};

/** 把 token 导出到插件配置，配置随思源同步到移动端 */
const syncCreds = async () => {
    if (!shell.supported()) {
        return;
    }
    try {
        const value = await shell.exportCredentials("jike");
        if (value && value.token) {
            creds.set("jike", value);
        }
    } catch (error) {
        console.warn("[block-share] 导出即刻登录态失败", error);
    }
};

/**
 * 即刻的话题语法是单向井号 `#话题`，微博是双向 `#话题#`。
 * 采集层统一按微博语法生成，这里只把「我们自己生成的那些话题」降级，
 * 用已知话题名精确替换，避免误伤用户正文里手敲的 #。
 */
const toJikeTopics = (text, tags) => (tags || []).reduce((acc, tag) => {
    const clean = String(tag || "").replace(/[#\n\r]/g, "").trim();
    if (!clean) {
        return acc;
    }
    return acc.split("#" + clean + "#").join("#" + clean);
}, text);

/**
 * 鉴权头。
 *
 * deviceId 为空时不要发这个头：上传域名的网关对「存在但为空」的设备头会直接 401，
 * 而 api 域对此宽容，所以发帖正常、传图 401 这种割裂现象就是这么来的。
 */
const authHeaders = (token, deviceId) => {
    const headers = {"x-jike-access-token": token, "platform": "web"};
    if (deviceId) {
        headers["x-jike-device-id"] = deviceId;
    }
    return headers;
};

/** 解析上传凭证：即刻回 {data: {uptoken}} */
const parseUploadToken = (result) => {
    if (result.status === 401) {
        throw new Error(t("jikeTokenRejected", "即刻上传凭证被拒绝（HTTP 401）：请先在桌面端重新扫码登录即刻，再等配置同步到移动端"));
    }
    let json = null;
    try {
        json = JSON.parse(result.text);
    } catch (error) {
        throw new Error(t("jikeTokenUnparsable", "即刻上传凭证无法解析（HTTP {status}）：{detail}",
            {status: result.status, detail: String(result.text).slice(0, 160)}));
    }
    const data = (json && json.data) || json || {};
    const uptoken = data.uptoken || data.token || "";
    if (!uptoken) {
        throw new Error(t("jikeTokenMissing", "即刻上传凭证缺失：{detail}",
            {detail: JSON.stringify(json).slice(0, 200)}));
    }
    return {uptoken};
};

/**
 * 七牛直传结果：成功回 {key, hash}，失败回 {error: "..."}。
 *
 * 必须严格校验 key：之前拿不到 key 时回退成上传前的占位 key，
 * 结果是「动态发成功、图却没上去」这种静默失败，比报错糟得多。
 */
const parseUploadResult = (result) => {
    if (result.status !== 200) {
        throw new Error(t("jikeUploadHttpFailed", "即刻图片上传失败（HTTP {status}）：{detail}",
            {status: result.status, detail: String(result.text).slice(0, 160)}));
    }
    let json = null;
    try {
        json = JSON.parse(result.text);
    } catch (error) {
        json = null;
    }
    if (!json) {
        throw new Error(t("jikeUploadUnparsable", "即刻图片上传返回无法解析：{detail}",
            {detail: String(result.text).slice(0, 160)}));
    }
    if (json.error) {
        throw new Error(t("jikeUploadFailed", "即刻图片上传失败：{detail}",
            {detail: String(json.error).slice(0, 160)}));
    }
    if (!json.key) {
        throw new Error(t("jikeUploadNoKey", "即刻图片上传未返回 key：{detail}",
            {detail: JSON.stringify(json).slice(0, 160)}));
    }
    return json.key;
};

/**
 * 上传单张图片，返回 picture key。
 *
 * 两步：GET 换七牛上传令牌 -> 直传七牛（multipart 只传 token + file）。
 */
const uploadImage = async (dataUrl) => {
    const mimeMatch = /^data:([^;,]+)/.exec(String(dataUrl || ""));
    const filename = "image." + multipart.extensionOf((mimeMatch && mimeMatch[1]) || "image/jpeg");
    if (!shell.supported()) {
        const saved = creds.get("jike");
        if (!saved || !saved.token) {
            throw new Error(t("jikeNoCreds", "没有即刻登录态：请先在桌面端登录即刻，登录态会随思源同步过来（浏览器 / Docker 端同理）"));
        }
        const tokenResult = await net.proxy({
            url: TOKEN_URL,
            method: "GET",
            contentType: "application/json",
            headers: Object.assign({
                "Origin": SITE,
                "Referer": SITE + "/",
                "User-Agent": BROWSER_UA,
            }, authHeaders(saved.token, saved.deviceId)),
        });
        const {uptoken} = parseUploadToken(tokenResult);
        const {mime, bytes} = multipart.dataUrlToBytes(dataUrl);
        const file = multipart.build([
            {name: "token", value: uptoken},
            {name: "file", bytes, filename, mime},
        ]);
        const result = await net.proxyBinary({
            url: QINIU_UPLOAD_URL,
            method: "POST",
            contentType: file.contentType,
            bytes: file.body,
            timeout: 60000,
        });
        return parseUploadResult(result);
    }

    const data = await shell.run("jike", `
        var token = localStorage.getItem("JK_ACCESS_TOKEN") || "";
        var deviceId = localStorage.getItem("JK_DEVICE_ID") || "";
        var headers = {"x-jike-access-token": token, "platform": "web"};
        if (deviceId) { headers["x-jike-device-id"] = deviceId; }
        var tokenRes = await fetch(${JSON.stringify(TOKEN_URL)}, {method: "GET", headers: headers});
        var tokenText = await tokenRes.text();
        var tokenJson = null;
        try { tokenJson = JSON.parse(tokenText); } catch (e) {}
        var d = (tokenJson && tokenJson.data) || tokenJson || {};
        var uptoken = d.uptoken || d.token || "";
        if (!uptoken) {
            return {stage: "token", status: tokenRes.status, text: String(tokenText).slice(0, 300)};
        }
        var blob = await (await fetch(${JSON.stringify(dataUrl)})).blob();
        var form = new FormData();
        form.append("token", uptoken);
        form.append("file", blob, ${JSON.stringify(filename)});
        var uploadRes = await fetch(${JSON.stringify(QINIU_UPLOAD_URL)}, {method: "POST", body: form});
        var uploadText = await uploadRes.text();
        return {
            stage: "upload",
            status: uploadRes.status,
            text: String(uploadText).slice(0, 300)
        };
    `, 90000);

    if (data.stage === "token") {
        throw new Error(t("jikeTokenFetchFailed", "即刻上传凭证获取失败（HTTP {status}）：{detail}",
            {status: data.status, detail: data.text}));
    }
    return parseUploadResult({status: data.status, text: data.text});
};

/** 判断错误是否属于「没登录 / 登录失效」，命中则由面板自动弹登录窗并重试 */
const needsLogin = (error) => {
    const message = String((error && error.message) || error);
    // 中英两套文案都要认：词条缺英文时会回退中文，装了英文则走后半段
    return /登录已失效|未登录|重新登录|HTTP 401|上传凭证被拒绝|log ?in|logged in|login expired/i.test(message);
};

/** 解析发帖结果：即刻 REST 返回 {success: true, data: {...}} */
const parseCreate = (result) => {
    // 先判 401：网关拦掉时返回的是 openresty 的 HTML，先解析 JSON 只会得到「无法解析」这种没用的报错
    if (result.status === 401) {
        creds.drop("jike");
        shell.resetAuth("jike");
        throw new Error(t("jikeLoginExpired", "即刻登录已失效：请在桌面端重新扫码登录一次"));
    }
    let json = null;
    try {
        json = JSON.parse(result.text);
    } catch (error) {
        throw new Error(t("jikeCreateUnparsable", "即刻返回无法解析（HTTP {status}）：{detail}",
            {status: result.status, detail: String(result.text).slice(0, 160)}));
    }
    const post = Array.isArray(json.data) ? json.data[0] : json.data;
    if (!post || !post.id) {
        throw new Error(t("jikePublishFailed", "即刻发布失败（HTTP {status}）：{detail}",
            {status: result.status, detail: String(result.text).slice(0, 200)}));
    }
    return {url: SITE + "/post/" + post.id, raw: result.text};
};

/** 无 webview 端（移动端 / 浏览器端 / Docker 端）：用同步过来的 token，经内核转发发帖 */
const publishViaProxy = async (content, pictureKeys) => {
    const saved = creds.get("jike");
    if (!saved || !saved.token) {
        throw new Error(t("jikeNoCredsShort", "没有即刻登录态：请先在桌面端登录即刻，登录态会随思源同步过来"));
    }
    const result = await net.proxy({
        url: API_CREATE,
        method: "POST",
        contentType: "application/json",
        headers: {
            "accept": "application/json",
            "x-jike-access-token": saved.token,
            "x-jike-device-id": saved.deviceId || "",
            "platform": "web",
        },
        body: JSON.stringify({
            content,
            pictureKeys: pictureKeys || [],
            syncToPersonalUpdate: true,
        }),
    });
    try {
        return parseCreate(result);
    } catch (error) {
        if (result.status === 401) {
            creds.drop("jike");
        }
        throw error;
    }
};

/** 发一条即刻动态（纯文字或图文） */
const publish = async ({text, tags, pictureKeys}) => {
    const content = toJikeTopics(text, tags);
    if (!shell.supported()) {
        return publishViaProxy(content, pictureKeys);
    }
    const result = await shell.run("jike", `
        var token = localStorage.getItem("JK_ACCESS_TOKEN") || "";
        var deviceId = localStorage.getItem("JK_DEVICE_ID") || "";
        if (!token) {
            throw new Error(${JSON.stringify(t("jikeAccessTokenMissing", "未取到 JK_ACCESS_TOKEN，请重新登录即刻"))});
        }
        var res = await fetch(${JSON.stringify(API_CREATE)}, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/json",
                "accept": "application/json",
                "x-jike-access-token": token,
                "x-jike-device-id": deviceId,
                "platform": "web"
            },
            body: JSON.stringify({
                content: ${JSON.stringify(content)},
                pictureKeys: ${JSON.stringify(pictureKeys || [])},
                syncToPersonalUpdate: true
            })
        });
        var raw = await res.text();
        return {status: res.status, raw: raw};
    `);

    const parsed = parseCreate({status: result.status, text: result.raw});
    // 发成功顺手刷新一次，保证移动端拿到的是最新 token
    await syncCreds();
    return parsed;
};

module.exports = {
    id: "jike",
    /** 面板上展示的平台名，取词条以便跟随界面语言 */
    get name() {
        return t("jikeName", "即刻");
    },
    maxLength: MAX_LENGTH,
    maxImages: 9,
    experimental: false,
    supportsImage: true,
    isLoggedIn,
    needsLogin,
    login,
    uploadImage,
    publish,
};
    },
    "lib/multipart.js": function (require, module, exports) {
/**
 * 块发布 —— multipart/form-data 拼装
 *
 * 内核转发只能传字符串，图片得先拼成完整的 multipart 字节流再整体 base64 过去，
 * 所以这里手工拼（浏览器原生的 FormData 是流式对象，拿不到字节）。
 */

const encoder = new TextEncoder();

const {t} = require("./i18n.js");

/** dataURL -> {mime, bytes} */
const dataUrlToBytes = (dataUrl) => {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ""));
    if (!match) {
        throw new Error(t("multipartBadDataUrl", "图片数据格式无法识别"));
    }
    const mime = match[1] || "image/jpeg";
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return {mime, bytes};
};

/**
 * 拼 multipart 请求体。
 *
 * @param fields [{name, value?, bytes?, filename?, mime?}]，带 filename 的按文件段处理
 * @returns {{body: Uint8Array, contentType: string}}
 */
const build = (fields) => {
    const boundary = "----BlockPublish" + Date.now().toString(36) +
        Math.random().toString(36).slice(2, 6);
    const chunks = [];
    fields.forEach((field) => {
        let head = "--" + boundary + "\r\n" +
            'Content-Disposition: form-data; name="' + field.name + '"';
        if (field.filename) {
            head += '; filename="' + field.filename + '"';
        }
        head += "\r\n";
        if (field.filename) {
            head += "Content-Type: " + (field.mime || "application/octet-stream") + "\r\n";
        }
        head += "\r\n";
        chunks.push(encoder.encode(head));
        chunks.push(field.bytes || encoder.encode(String(field.value == null ? "" : field.value)));
        chunks.push(encoder.encode("\r\n"));
    });
    chunks.push(encoder.encode("--" + boundary + "--\r\n"));

    const total = chunks.reduce((sum, part) => sum + part.length, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    chunks.forEach((part) => {
        body.set(part, offset);
        offset += part.length;
    });
    return {body, contentType: "multipart/form-data; boundary=" + boundary};
};

/** 由 mime 推一个合理的扩展名 */
const extensionOf = (mime) => String(mime || "").split("/")[1].replace(/^jpeg$/, "jpg") || "jpg";

module.exports = {build, dataUrlToBytes, extensionOf};
    },
    "lib/net.js": function (require, module, exports) {
/* global window, atob, TextDecoder */
/**
 * 块发布 —— 无 webview 端的请求通道
 *
 * 桌面端所有请求都在 webview 的站内上下文里发起（见 shell.js）；
 * 移动端没有 Electron 会话，改用思源内核的 /api/network/forwardProxy 代发请求：
 *   · 绕开 CORS；
 *   · 自己带 Cookie / x-jike-* 等请求头（这些值来自桌面端导出、随同步过来的凭据）。
 */

const {t} = require("./i18n.js");

const apiToken = () => {
    const config = window.siyuan && window.siyuan.config;
    return (config && config.api && config.api.token) || "";
};

const kernelPost = async (api, payload) => {
    const headers = {"Content-Type": "application/json"};
    const token = apiToken();
    if (token) {
        headers.Authorization = "Token " + token;
    }
    const response = await fetch(api, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
    });
    const json = await response.json();
    if (!json || json.code !== 0) {
        throw new Error((json && json.msg) || t("netRequestFailed", "内核请求失败（HTTP {status}）", {status: response.status}));
    }
    return json.data;
};

const decodeBase64 = (value) => {
    const binary = atob(String(value || ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder("utf-8").decode(bytes);
};

/** 字节数组转 base64（分块拼接，避免大图触发参数数量上限） */
const encodeBase64 = (bytes) => {
    let binary = "";
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
};

const toResult = (data) => {
    let text = data && data.body;
    if (data && data.bodyEncoding && /base64/i.test(data.bodyEncoding)) {
        text = decodeBase64(text);
    }
    return {
        status: Number(data && data.status) || 0,
        text: typeof text === "string" ? text : String(text == null ? "" : text),
    };
};

/**
 * 经内核转发一个 HTTP 请求。
 *
 * 注意：不要传 payloadEncoding。实测传 "text" 会让内核把 payload 当成非法编码处理，
 * 结果是请求体被丢成空字符串（微博报「内容不能为空」、即刻报「不能发送空白动态」）。
 * 不传该字段时 payload 按原样发送，才是正确用法。
 *
 * @returns {{status: number, text: string}}
 */
const proxy = async ({url, method, headers, body, contentType, timeout}) => {
    const data = await kernelPost("/api/network/forwardProxy", {
        url,
        method: method || "GET",
        timeout: timeout || 20000,
        contentType: contentType || "application/octet-stream",
        headers: Object.keys(headers || {}).map((name) => ({[name]: String(headers[name])})),
        payload: body || "",
    });
    return toResult(data);
};

/**
 * 转发一个二进制请求体（图片上传用）。
 *
 * 与文本请求的唯一区别：payload 要先 base64 编码，并带上 payloadEncoding: "base64-std"，
 * 内核才会把这段 base64 还原成原始字节发出去。
 */
const proxyBinary = async ({url, method, headers, bytes, contentType, timeout}) => {
    const data = await kernelPost("/api/network/forwardProxy", {
        url,
        method: method || "POST",
        timeout: timeout || 60000,
        contentType: contentType || "application/octet-stream",
        headers: Object.keys(headers || {}).map((name) => ({[name]: String(headers[name])})),
        payload: encodeBase64(bytes || new Uint8Array(0)),
        payloadEncoding: "base64-std",
    });
    return toResult(data);
};

module.exports = {proxy, proxyBinary, kernelPost};
    },
    "lib/render/caps.js": function (require, module, exports) {
/**
 * 块分享（Block Share）—— 平台能力表
 *
 * 所有「平台差异」只允许出现在这里，渲染器不写任何 if (platform === ...)。
 * 新增平台 = 在这张表加一项（必要时选一套标记），不动渲染逻辑。
 *
 * 两套标记：
 *   emoji 版  用 ⭕ ▪️ ▫️ 1️⃣ ✅ 表达块级层级
 *   plain 版  退回纯符号，适合发工作群等不适合 emoji 的场合
 */

const NUM_EMOJI = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];

const MAX_LENGTH = 2000;

const PLATFORMS = {
    weibo: {
        id: "weibo",
        name: "微博",
        limit: MAX_LENGTH,
        /** 微博话题是双向井号 */
        tag: (name) => "#" + name + "#",
        /** 微博允许图文共存 */
        dropLinkWhenImage: false,
    },
    jike: {
        id: "jike",
        name: "即刻",
        limit: MAX_LENGTH,
        /** 即刻话题是单向井号 */
        tag: (name) => "#" + name,
        /** 即刻「动态不能同时带图片和链接」 */
        dropLinkWhenImage: true,
    },
};

const capsOf = (id) => PLATFORMS[id] || PLATFORMS.weibo;

/** 各块级的标记函数 */
const marksOf = (caps, emoji) => {
    // 关闭 emoji 排版 = 直接给渲染后的原始内容：不加符号、不加缩进、不改表格形态
    if (!emoji) {
        return {
            heading: (text) => text,
            bullet: () => "",
            ordered: () => "",
            task: (done, text) => text,
            quote: (text) => text,
            code: (text) => text,
            table: (rows) => rows.map((cells) => cells.join(" ")).join("\n"),
            divider: () => "---",
            tag: (name) => caps.tag(name),
            link: (href) => href,
        };
    }
    return {
        /** 标题：前缀 ⭕ */
        heading: (text) => "⭕ " + text,

        /** 无序列表：所有层级统一用中号空心方块，层级靠缩进表达 */
        bullet: () => "◽",

        /** 有序列表：各层都用数字 emoji，超过 10 回退纯数字（避免 1️⃣1️⃣ 这种怪形状） */
        ordered: (index) => (NUM_EMOJI[index - 1] || index + "."),

        /** 待办：用勾选方块表达状态 */
        task: (done, text) => (done ? "✅" : "⬜") + text,

        /** 引用：一个 💬 带出「这是引用」的语义，正文用「」包住 */
        quote: (text) => "💬「" + text + "」",

        /** 代码块：标记独占一行，代码原样保留缩进 */
        code: (text) => "💻\n" + text,

        /** 表格：逐行转「列｜列」，只在首行打一个标记 */
        table: (rows) => rows
            .map((cells, index) => (index === 0 ? "📊" : "") + cells.join("｜"))
            .join("\n"),

        divider: () => "---",

        tag: (name) => caps.tag(name),

        link: (href) => href,
    };
};

module.exports = {PLATFORMS, capsOf, marksOf, MAX_LENGTH};
    },
    "lib/render/fit.js": function (require, module, exports) {
/**
 * 块分享（Block Share）—— 超长裁剪
 *
 * 微博、即刻都是 2000 字上限。字符级截断会把句子劈半、把摘要尾注挤掉，
 * 所以按「块优先级」整块删除：代码 < 引用 < 表格 < 列表 < 正文 < 标题。
 */

const noteOf = (chars) => "…（原文 " + chars + " 字，已节选）";

const measure = (parts) => parts.reduce((total, part, index) => total + part.text.length + (index ? 2 : 0), 0);

const join = (parts) => parts.map((part) => part.text).join("\n\n");

/**
 * @returns {{text: string, trimmed: boolean, removed: number, total: number}}
 */
const fit = (parts, limit) => {
    const items = parts || [];
    const total = measure(items);
    if (!limit || total <= limit) {
        return {text: join(items), trimmed: false, removed: 0, total};
    }

    const rest = items.slice();
    const note = "\n\n" + noteOf(total);
    let removed = 0;

    // 每次都砍「优先级最低、且位置最靠后」的那一块，保住开头的标题和首段
    while (rest.length > 1 && measure(rest) + note.length > limit) {
        let index = 0;
        for (let i = 1; i < rest.length; i += 1) {
            if (rest[i].priority <= rest[index].priority) {
                index = i;
            }
        }
        rest.splice(index, 1);
        removed += 1;
    }

    let body = join(rest);
    if (body.length + note.length > limit) {
        // 单块本身就超限（比如整篇都在一个代码块里），只能硬截
        body = body.slice(0, Math.max(0, limit - note.length - 1)).replace(/\s+$/, "");
    }

    return {text: body + note, trimmed: true, removed, total};
};

module.exports = {fit, measure};
    },
    "lib/render/parse-dom.js": function (require, module, exports) {
/* global DOMParser */
/**
 * 块分享（Block Share）—— DOM → IR
 *
 * 为什么吃 DOM 而不吃 kramdown：kramdown 是思源的「编辑态语法」，IAL、单/双引号锚文本、
 * 带空格的图片路径这些细节全都要靠正则硬啃，思源一改就崩。getBlockDOM 返回的是
 * 渲染态 HTML，`data-type` / `data-id` / `src` 都是现成语义，遍历即可。
 *
 * 产出 IR：
 *   块级  heading / para / list / quote / code / table / divider / formula / image
 *   行内  text / ref / tag / formula / link
 */

const {fetchSyncPost} = require("siyuan");
const {t} = require("../i18n.js");

/** 思源块 ID */
const BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/;

const getBlockDOM = async (id) => {
    const response = await fetchSyncPost("/api/block/getBlockDOM", {id});
    if (response.code !== 0 || !response.data) {
        throw new Error((response && response.msg) || t("parseBlocksFailed", "读取块内容失败"));
    }
    return response.data.dom || "";
};

const getBlockInfo = async (id) => {
    const response = await fetchSyncPost("/api/block/getBlockInfo", {id});
    if (response.code !== 0 || !response.data) {
        return null;
    }
    return response.data;
};

/** 读取块引用默认锚文本 */
const getRefText = async (id) => {
    try {
        const response = await fetchSyncPost("/api/block/getRefText", {id});
        if (response.code === 0 && response.data) {
            return String(response.data).trim();
        }
    } catch (error) {
        console.warn("[block-share] getRefText failed", id, error);
    }
    return "";
};

const isAttrNode = (el) => el.classList && el.classList.contains("protyle-attr");

/** 收集图片：本地资产进图片清单，外链只计数 */
const pushImage = (el, ctx) => {
    if (!el) {
        return;
    }
    // 段落里的图片是 <span data-type="img"><img src="..."></span>，
    // src 在内层 img 上，直接取外层属性会永远拿到空值。
    const target = el.tagName === "IMG" ? el : el.querySelector("img");
    if (!target) {
        return;
    }
    const src = String(target.getAttribute("src") || "").trim();
    if (!src) {
        return;
    }
    // 兼容 ./assets/x.png 和 /assets/x.png 这两种写法
    const local = src.replace(/^\.?\//, "");
    if (/^assets\//.test(local)) {
        ctx.images.push({path: local, name: local.split("/").pop() || "image"});
    } else if (/^https?:/i.test(src)) {
        ctx.stats.remoteImage += 1;
    }
};

/** 行内遍历：把 DOM 拍平成行内 IR */
const walkInline = (node, out, ctx) => {
    Array.from(node.childNodes).forEach((child) => {
        if (child.nodeType === 3) {
            out.push({type: "text", value: child.nodeValue});
            return;
        }
        if (child.nodeType !== 1) {
            return;
        }
        const el = child;
        if (isAttrNode(el)) {
            return;
        }
        const dataType = el.getAttribute("data-type") || "";
        const tagName = el.tagName;

        // 双链只取锚文本，后面平铺成普通文字（不转话题）
        if (dataType === "block-ref") {
            out.push({
                type: "ref",
                id: el.getAttribute("data-id") || "",
                anchor: (el.textContent || "").trim(),
            });
            return;
        }
        // 标签 -> 话题
        if (dataType === "tag") {
            out.push({type: "tag", value: (el.textContent || "").replace(/^#/, "").replace(/#$/, "").trim()});
            return;
        }
        // 公式：data-content 里是原文，textContent 是渲染后的 katex 产物
        if (dataType === "inline-math" || dataType === "inline-math-block") {
            out.push({type: "formula", value: el.getAttribute("data-content") || ""});
            ctx.stats.formula += 1;
            return;
        }
        if (dataType === "code" || tagName === "CODE") {
            out.push({type: "text", value: el.textContent || ""});
            return;
        }
        if (dataType === "a" || tagName === "A") {
            out.push({
                type: "link",
                // 思源的链接是 <span data-type="a" data-href="...">，地址在 data-href 上
                href: el.getAttribute("data-href") || el.getAttribute("href") || "",
                text: (el.textContent || "").trim(),
            });
            return;
        }
        if (dataType === "img" || tagName === "IMG") {
            pushImage(el, ctx);
            return;
        }
        if (tagName === "BR") {
            out.push({type: "text", value: "\n"});
            return;
        }
        // 批注标记不参与正文
        if (dataType === "inline-memo") {
            return;
        }
        // 列表项的项目符号/编号（<div class="protyle-action">1.</div>）不是正文，跳过
        if (el.classList && el.classList.contains("protyle-action")) {
            return;
        }
        // 加粗/斜体/删除线/高亮/上下标等一律拍平成文字
        walkInline(el, out, ctx);
    });
};

const inlinesOf = (el, ctx) => {
    const out = [];
    walkInline(el, out, ctx);
    return out;
};

const tableRows = (el) => Array.from(el.querySelectorAll("table tr"))
    .map((tr) => Array.from(tr.children)
        .filter((cell) => cell.tagName === "TD" || cell.tagName === "TH")
        .map((cell) => (cell.textContent || "").trim()))
    .filter((cells) => cells.length);

const codeText = (el) => {
    const highlight = el.querySelector(".hljs");
    if (highlight) {
        return (highlight.textContent || "").replace(/\u200b/g, "").replace(/\s+$/, "");
    }
    const clone = el.cloneNode(true);
    Array.from(clone.querySelectorAll(".protyle-attr, .protyle-action")).forEach((node) => node.remove());
    return (clone.textContent || "").replace(/\u200b/g, "").replace(/\s+$/, "");
};

/** 单个列表项：正文行内 + 嵌套列表 + 待办状态 */
const parseListItem = (item, ctx, depth) => {
    const taskAttr = item.getAttribute("data-task");
    const inlines = [];
    const children = [];
    Array.from(item.children).forEach((child) => {
        const type = child.getAttribute("data-type");
        if (type === "NodeList") {
            const nested = parseList(child, ctx, depth + 1);
            if (nested.items.length) {
                children.push(nested);
            }
            return;
        }
        if (type === "NodeParagraph") {
            walkInline(child, inlines, ctx);
            return;
        }
        if (type && !isAttrNode(child)) {
            walkBlock(child, children, ctx, depth + 1);
        }
    });
    return {
        inlines,
        children,
        // 思源渲染出来的已完成标记是大写 X（data-task="X"），这里不区分大小写
        task: taskAttr === null ? null : (taskAttr.toLowerCase() === "x" ? "done" : "todo"),
    };
};

/** 列表：有序/无序 + 待办 + 嵌套 */
const parseList = (el, ctx, depth) => {
    const ordered = (el.getAttribute("data-subtype") || "u") === "o";
    const items = [];
    Array.from(el.children).forEach((item) => {
        if (item.getAttribute("data-type") !== "NodeListItem") {
            return;
        }
        items.push(parseListItem(item, ctx, depth));
    });
    return {type: "list", ordered, depth, items};
};

/** 块级遍历 */
const walkBlock = (el, out, ctx, depth) => {
    const dataType = el.getAttribute("data-type") || "";

    switch (dataType) {
        case "NodeDocument":
        case "NodeSuperBlock":
        case "NodeBlockquote": {
            if (dataType === "NodeBlockquote") {
                const inner = [];
                Array.from(el.children).forEach((child) => {
                    if (child.getAttribute("data-type") && !isAttrNode(child)) {
                        walkBlock(child, inner, ctx, depth);
                    }
                });
                out.push({type: "quote", blocks: inner});
                return;
            }
            Array.from(el.children).forEach((child) => {
                if (child.getAttribute && child.getAttribute("data-type") && !isAttrNode(child)) {
                    walkBlock(child, out, ctx, depth);
                }
            });
            return;
        }
        case "NodeHeading": {
            const match = String(el.className || "").match(/\bh([1-6])\b/);
            out.push({
                type: "heading",
                level: Number(match ? match[1] : (el.getAttribute("data-subtype") || 1)),
                inlines: inlinesOf(el, ctx),
            });
            return;
        }
        case "NodeParagraph": {
            out.push({type: "para", inlines: inlinesOf(el, ctx)});
            return;
        }
        case "NodeList": {
            const list = parseList(el, ctx, depth);
            if (list.items.length) {
                out.push(list);
            }
            return;
        }
        case "NodeListItem": {
            // 用户直接选中列表项时，把它当作「只含一项的列表」，
            // 保留项目符号/编号与层级；否则会退化成段落，把项目符号和子列表全拼进正文。
            out.push({
                type: "list",
                ordered: (el.getAttribute("data-subtype") || "u") === "o",
                depth,
                items: [parseListItem(el, ctx, depth)],
            });
            return;
        }
        case "NodeCodeBlock": {
            out.push({type: "code", text: codeText(el)});
            ctx.stats.code += 1;
            return;
        }
        case "NodeTable": {
            const rows = tableRows(el);
            if (rows.length) {
                out.push({type: "table", rows});
                ctx.stats.table += 1;
            }
            return;
        }
        case "NodeThematicBreak": {
            out.push({type: "divider"});
            return;
        }
        case "NodeImage": {
            pushImage(el.querySelector("img"), ctx);
            return;
        }
        case "NodeMathBlock": {
            out.push({type: "formula", value: el.getAttribute("data-content") || ""});
            ctx.stats.formula += 1;
            return;
        }
        case "NodeBlockQueryEmbed":
        case "NodeVideo":
        case "NodeAudio":
        case "NodeIFrame":
        case "NodeWidget":
        case "NodeHTMLBlock": {
            ctx.stats.embed += 1;
            return;
        }
        default: {
            // 未知块：当段落兜底，至少不丢文字
            const inlines = inlinesOf(el, ctx);
            if (inlines.some((item) => item.type !== "text" || item.value.trim())) {
                out.push({type: "para", inlines});
            }
        }
    }
};

/** 遍历 IR 里所有行内节点 */
const eachInline = (blocks, fn) => {
    (blocks || []).forEach((block) => {
        if (block.inlines) {
            fn(block.inlines);
        }
        if (block.blocks) {
            eachInline(block.blocks, fn);
        }
        if (block.items) {
            block.items.forEach((item) => {
                fn(item.inlines);
                eachInline(item.children, fn);
            });
        }
    });
};

/** 补齐无锚文本的双链，并把所有话题名收集起来（面板切换语法要用） */
const resolveRefs = async (blocks, ctx) => {
    const pending = [];
    eachInline(blocks, (inlines) => {
        inlines.forEach((item) => {
            if (item.type === "ref" && !item.anchor && BLOCK_ID_RE.test(item.id)) {
                pending.push(item);
            }
        });
    });
    if (pending.length) {
        const texts = await Promise.all(pending.map((item) => getRefText(item.id)));
        pending.forEach((item, index) => {
            item.anchor = (texts[index] || "").trim();
        });
    }
    eachInline(blocks, (inlines) => {
        inlines.forEach((item) => {
            // 双链锚文本也收进来：面板开了「双链转标签」时要按话题语法替换
            if (item.type === "ref" && item.anchor) {
                ctx.tags.push(item.anchor);
            }
            if (item.type === "tag" && item.value) {
                ctx.tags.push(item.value);
            }
        });
    });
};

/** 小并发拉取，避免长文档逐块串行请求过慢，同时保持结果顺序 */
const mapLimit = async (items, limit, fn) => {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (true) {
            const index = next;
            next += 1;
            if (index >= items.length) {
                return;
            }
            results[index] = await fn(items[index], index);
        }
    };
    const size = Math.min(limit, items.length);
    await Promise.all(Array.from({length: size}, () => worker()));
    return results;
};

/**
 * 解析若干块为 IR。
 *
 * @param ids 块 ID 数组（已去重、已剔除祖先包含的子块）
 */
const parseBlocks = async (ids) => {
    const ctx = {
        images: [],
        tags: [],
        stats: {embed: 0, formula: 0, table: 0, code: 0, remoteImage: 0},
    };
    const blocks = [];
    let title = "";
    let docId = "";

    const fetched = await mapLimit(ids, 5, async (id) => {
        const [dom, info] = await Promise.all([getBlockDOM(id), getBlockInfo(id)]);
        return {id, dom, info};
    });
    for (const {id, dom, info} of fetched) {
        const isDoc = !!(info && info.rootID && info.rootID === id);
        if (isDoc) {
            docId = id;
            title = (info && info.rootTitle) || "";
        }
        const doc = new DOMParser().parseFromString("<div id=\"__bs_root\">" + dom + "</div>", "text/html");
        const root = doc.getElementById("__bs_root");
        if (!root) {
            continue;
        }
        Array.from(root.children).forEach((child) => {
            if (child.getAttribute && child.getAttribute("data-type") && !isAttrNode(child)) {
                walkBlock(child, blocks, ctx, 0);
            }
        });
    }

    await resolveRefs(blocks, ctx);
    return {blocks, images: ctx.images, tags: ctx.tags, stats: ctx.stats, docId, title: title.trim()};
};

module.exports = {parseBlocks, getBlockInfo};
    },
    "lib/render/text.js": function (require, module, exports) {
/**
 * 块分享（Block Share）—— IR → 纯文本
 *
 * 输出的是「块级部件」数组而不是一整段字符串，因为长度裁剪要按块优先级砍，
 * 而不是从字符串尾部切片（那样会把句子劈成半截，还可能正好砍在 #话题 中间）。
 */

const {marksOf} = require("./caps.js");

/** 行内拍平：只留文字，强调类样式一律丢弃 */
const inlineText = (inlines, ctx) => (inlines || []).map((item) => {
    switch (item.type) {
        case "text":
            return item.value || "";
        case "ref":
            // 双链默认只取锚文本平铺；面板开启「双链转标签」时按平台话题语法输出
            if (!item.anchor) {
                return "";
            }
            return ctx.refTags ? ctx.marks.tag(item.anchor) : item.anchor;
        case "tag":
            return item.value ? ctx.marks.tag(item.value) : "";
        case "formula":
            return item.value || "";
        case "link": {
            const label = item.text || "";
            const href = item.href || "";
            if (!href) {
                return label;
            }
            // 图文互斥的平台（即刻）：只去掉地址，保留链接文字，不能整段吞掉
            if (ctx.dropLink) {
                return label;
            }
            if (!label || label === href) {
                return href;
            }
            // 文字与地址都留：短动态里链接文字往往才是读者要的信息
            return label + " " + href;
        }
        default:
            return "";
    }
}).join("");

/**
 * 段落内清洗：保留硬换行。
 *
 * 思源 DOM 里的 \n 都是真实换行（软换行不进 DOM），早期版本把它压成空格，
 * 结果整段内容挤成一坨，必须原样保留。
 */
const inlineClean = (text) => String(text || "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();

const blockClean = (text) => String(text || "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/**
 * 缩进用全角空格（U+3000）。
 *
 * 用全角而不是半角：微博、即刻客户端对连续半角空格的处理不一致，
 * 有的会把行首空格吃掉或压得很窄。
 *
 * 两个不同的量：
 *   INDENT  每一层嵌套列表的缩进，4 个全角空格（emoji 字形约 1.1~1.3em，给足才看得出来）
 *   CONT    列表项里补充行 / 硬换行的缩进，2 个全角空格，贴着条目走
 */
const INDENT = "　　　　";
const CONT = "　　";

const indentOf = (depth) => INDENT.repeat(Math.max(0, depth || 0));

const renderList = (list, ctx) => {
    const lines = [];
    // 关闭 emoji 排版时不做任何缩进加工，直接给原始内容
    const pad = ctx.indent ? indentOf(list.depth) : "";
    list.items.forEach((item, index) => {
        const body = inlineClean(inlineText(item.inlines, ctx));
        const childTexts = (item.children || [])
            .map((child) => {
                const text = renderBlock(child, ctx).text;
                if (!text) {
                    return "";
                }
                // 嵌套列表自带层级缩进；列表项里的普通块让一层即可 ——
                // 一个全角空格的宽度已经约等于一个 emoji，再加就过宽了
                if (child.type === "list") {
                    return text;
                }
                const childPad = ctx.indent ? indentOf(list.depth) + CONT : "";
                return text.split("\n").map((line) => childPad + line).join("\n");
            })
            .filter(Boolean);
        // 空条目（只有嵌套列表，或解析出错）不要输出一个孤零零的符号
        if (!body && !childTexts.length) {
            return;
        }
        if (body) {
            let prefix;
            if (item.task) {
                prefix = ctx.marks.task(item.task === "done", "");
            } else if (list.ordered) {
                prefix = ctx.marks.ordered(index + 1, list.depth);
            } else {
                prefix = ctx.marks.bullet(list.depth);
            }
            const bodyLines = body.split("\n");
            lines.push((pad + prefix + bodyLines[0]).replace(/\s+$/, ""));
            // 条目内的硬换行：后续行对齐到文字位置，不要顶格
            bodyLines.slice(1).forEach((line) => {
                // 条目内的硬换行：只让一层缩进（一个全角空格≈一个 emoji 宽度）
                const bodyPad = ctx.indent ? CONT : "";
                lines.push((pad + bodyPad + line).replace(/\s+$/, ""));
            });
        }
        childTexts.forEach((text) => lines.push(text));
    });
    return lines.join("\n");
};

const renderBlock = (block, ctx) => {
    switch (block.type) {
        case "heading":
            return {text: ctx.marks.heading(inlineClean(inlineText(block.inlines, ctx))), priority: 100};
        case "para":
            return {text: inlineClean(inlineText(block.inlines, ctx)), priority: 90};
        case "list":
            return {text: renderList(block, ctx), priority: 80};
        case "formula":
            return {text: block.value || "", priority: 70};
        case "table":
            return {text: ctx.marks.table(block.rows || []), priority: 60};
        case "quote": {
            const inner = (block.blocks || [])
                .map((child) => renderBlock(child, ctx).text)
                .filter((text) => text && text.trim())
                .join("\n");
            return {text: inner ? ctx.marks.quote(inner) : "", priority: 50};
        }
        case "code":
            return {text: ctx.marks.code(block.text || ""), priority: 30};
        case "divider":
            return {text: ctx.marks.divider(), priority: 10};
        default:
            return {text: "", priority: 0};
    }
};

/**
 * IR -> 块级部件数组
 *
 * @param caps    平台能力（见 caps.js）
 * @param options {emoji?: boolean, hasImage?: boolean}
 * @returns {Array<{text: string, priority: number}>} priority 越大越不可删
 */
const renderBlocks = (blocks, caps, options = {}) => {
    const ctx = {
        marks: marksOf(caps, options.emoji !== false),
        indent: options.emoji !== false,
        refTags: !!options.refTags,
        dropLink: !!caps.dropLinkWhenImage && !!options.hasImage,
    };
    const parts = [];
    (blocks || []).forEach((block) => {
        const part = renderBlock(block, ctx);
        const text = blockClean(part.text);
        if (text) {
            parts.push({text, priority: part.priority});
        }
    });
    return parts;
};

module.exports = {renderBlocks, renderBlock, inlineClean};
    },
    "lib/shell.js": function (require, module, exports) {
/* global window, document */
/**
 * 块分享（Block Share）—— webview 壳层
 *
 * 核心设计：所有平台请求都在「站内页面上下文」里发起，而不是插件渲染进程。
 *
 * 为什么必须这样：
 *   1. cookie 是 HttpOnly 的（微博 SUB 等），渲染层读不到，也设不了 Cookie 头；
 *   2. 渲染层 fetch 跨域会被 CORS 拦，而站内页面发同源请求天然合法；
 *   3. 微博 picupload 要求 Origin/Referer 是 weibo.com，站内页面天然满足；
 *   4. 即刻/知乎这类有签名和指纹的接口，复用页面自身环境比离线复刻签名稳得多。
 *
 * 代价：常驻一个隐藏 webview。隐藏必须用「1×1 + opacity:0」而不是 display:none，
 * 后者会让 webview 被挂起，executeJavaScript 直接不工作。
 */

const {Dialog, showMessage} = require("siyuan");
const {t} = require("./i18n.js");

/** 独立会话分区：插件自己的 cookie 落在 persist:block-share，不污染思源主会话 */
const PARTITION = "persist:block-share";

/**
 * 伪装成正常 Chrome：
 *   · 必须去掉 Electron/xx 标识，否则即刻、知乎会判定为异常客户端；
 *   · 版本号要足够新，即刻的登录页会解析 UA 版本，低于 132 直接拦成「请使用新版浏览器」。
 */
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 当前端是否具备 Electron webview。
 *
 * 桌面端有 <webview>；移动端是 WebView 容器，没有这个标签，
 * 只能拿桌面端导出的凭据 + 内核转发来发布。
 */
const supported = () => {
    try {
        return typeof document.createElement("webview").executeJavaScript === "function";
    } catch (error) {
        return false;
    }
};

/** 从 Electron 会话分区里读某个域名下的全部 cookie（含 HttpOnly） */
const readCookies = async (domain) => {
    try {
        const remote = require("@electron/remote");
        const session = remote.session.fromPartition(PARTITION);
        const list = await session.cookies.get({});
        return list.filter((item) => {
            const owner = String(item.domain || "");
            return owner === domain || owner === "." + domain || owner.endsWith("." + domain);
        });
    } catch (error) {
        // remote 不可用（非 Electron 或禁用了 remote）时静默降级
        return [];
    }
};

const buildWebview = (url) => {
    const webview = document.createElement("webview");
    webview.setAttribute("partition", PARTITION);
    webview.setAttribute("useragent", UA);
    webview.setAttribute("allowpopups", "");
    webview.setAttribute("src", url);
    return webview;
};

const waitDomReady = (webview) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t("shellPageLoadTimeout", "页面加载超时"))), 30000);
    webview.addEventListener("dom-ready", () => {
        clearTimeout(timer);
        resolve();
    }, {once: true});
    webview.addEventListener("did-fail-load", (event) => {
        // -3 是用户主动中断（ABORTED），忽略
        if (event && event.errorCode === -3) {
            return;
        }
        clearTimeout(timer);
        reject(new Error(t("shellPageLoadFailed", "页面加载失败：{detail}",
            {detail: (event && event.errorDescription) || ""})));
    }, {once: true});
});

/**
 * 在指定 webview 里跑一段异步代码，拿到返回值。
 *
 * 不能直接把 Promise 交给 executeJavaScript：不同 Electron 版本对返回 Promise 的处理
 * 不一致，所以统一改成「写全局标记 + 轮询」，结果一定是可序列化的平凡值。
 */
const evalAsync = async (webview, body, timeout = 60000) => {
    if (!webview || typeof webview.executeJavaScript !== "function") {
        throw new Error(t("shellNoWebview", "当前环境不支持 webview（webviewTag 未开启）"));
    }
    const key = "__bs_r_" + Math.random().toString(36).slice(2);
    await webview.executeJavaScript(`(function(){
        window[${JSON.stringify(key)}] = {done: false};
        (async function(){
            try {
                var data = await (async function(){ ${body} })();
                window[${JSON.stringify(key)}] = {done: true, ok: true, data: data};
            } catch (e) {
                window[${JSON.stringify(key)}] = {done: true, ok: false, err: String((e && e.message) || e)};
            }
        })();
        return true;
    })();`);

    const started = Date.now();
    while (Date.now() - started < timeout) {
        const result = await webview.executeJavaScript(`window[${JSON.stringify(key)}]`);
        if (result && result.done) {
            await webview.executeJavaScript(`try{delete window[${JSON.stringify(key)}]}catch(e){}`);
            if (!result.ok) {
                throw new Error(result.err || t("shellRunFailed", "页面内请求失败"));
            }
            return result.data;
        }
        await sleep(150);
    }
    throw new Error(t("shellRunTimeout", "页面内请求超时"));
};

class Shell {
    constructor() {
        /** platform -> webview */
        this._views = new Map();
        /** platform -> Promise，避免并发重复创建 */
        this._pending = new Map();
        /** platform -> 是否已确认登录，避免每次都弹检测 */
        this._authCache = new Map();
    }

    /** 确保某个平台的常驻 webview 已创建并加载了目标站点 */
    async ensure(platform, url) {
        if (this._views.has(platform)) {
            return this._views.get(platform);
        }
        if (this._pending.has(platform)) {
            return this._pending.get(platform);
        }
        const task = (async () => {
            const host = document.createElement("div");
            host.className = "bs-shell-host";
            host.setAttribute("data-platform", platform);
            // 内联一份隐藏样式：不要依赖 index.css，否则插件样式没加载时
            // webview 会以默认块级元素铺在页面顶部，看起来像「弹了一下网页」。
            host.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;" +
                "opacity:0;pointer-events:none;overflow:hidden;z-index:-1;";
            document.body.appendChild(host);

            const webview = buildWebview(url);
            if (typeof webview.executeJavaScript !== "function") {
                host.remove();
                throw new Error(t("shellDesktopOnly", "当前环境不支持 webview，块分享只能在桌面端使用"));
            }
            // 先挂监听再插入，避免缓存命中时 dom-ready 早于监听注册导致永远等不到
            const ready = waitDomReady(webview);
            host.appendChild(webview);
            await ready;
            this._views.set(platform, webview);
            this._pending.delete(platform);
            return webview;
        })();
        this._pending.set(platform, task);
        return task;
    }

    /** 在站内页面上下文执行一段异步代码，body 里要 return 结果 */
    async run(platform, body, timeout) {
        const webview = this._views.get(platform);
        if (!webview) {
            throw new Error(t("shellNotReady", "页面未就绪，请先登录"));
        }
        return evalAsync(webview, body, timeout);
    }

    /**
     * 平台是否已登录：交给各平台在站内自查。
     *
     * 必须重试：微博/即刻都是 SPA，dom-ready 时昵称、token 还没渲染出来，
     * 一次判定会误报未登录，导致「弹一下登录窗又自动关掉」。
     * 命中后缓存，同一会话后续发布不再重复探测。
     */
    async isLoggedIn(platform, probe) {
        if (this._authCache.get(platform) === true) {
            return true;
        }
        const webview = this._views.get(platform);
        if (!webview) {
            return false;
        }
        for (let attempt = 0; attempt < 6; attempt += 1) {
            try {
                const ok = await evalAsync(webview,
                    "return await (async function(){ " + probe + " })();", 8000);
                if (ok) {
                    this._authCache.set(platform, true);
                    return true;
                }
            } catch (error) {
                // 页面还在切路由，下一轮再试
            }
            await sleep(500);
        }
        return false;
    }

    /** 登录成功后立刻标记，省掉下一次探测 */
    markLoggedIn(platform) {
        this._authCache.set(platform, true);
    }

    /** 凭据失效（401）时清掉缓存，下次会重新走登录 */
    resetAuth(platform) {
        this._authCache.delete(platform);
    }

    /**
     * 打开登录窗：原生 Dialog 里挂一个同分区 webview，登录态共享给常驻 webview。
     *
     * @param platform  平台标识
     * @param url       登录页
     * @param probe     站内自查表达式（返回布尔），为空则只能手动确认
     * @param title     窗口标题
     * @param prepare   页面就绪后、开始探测前在登录页里执行的脚本（如清理过期凭据）
     */
    openLogin({platform, url, probe, title, prepare}) {
        return new Promise((resolve) => {
            let settled = false;
            let timer = null;

            // 登录页的视口宽度 = webview 元素宽度，开太窄会被站点当成移动端/窄屏，
            // 直接给一个降级页（授权卡片）而不是二维码。这里按窗口尺寸放到接近桌面宽度。
            const viewportWidth = window.innerWidth || 1200;
            const viewportHeight = window.innerHeight || 800;
            const dialogWidth = Math.min(1020, Math.max(760, viewportWidth - 160));
            const dialogHeight = Math.min(820, Math.max(600, viewportHeight - 120));

            const dialog = new Dialog({
                title: title || t("shellLoginDialogTitle", "登录"),
                content: `<div class="b3-dialog__content bs-login-content">
    <div class="bs-login-host"></div>
    <div class="bs-login-hint ft__smaller ft__on-surface">${t("shellLoginHint", "登录完成后会自动检测；检测不到就点右下角按钮。")}</div>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel">${t("shellLoginCancel", "取消")}</button>
    <div class="fn__space"></div>
    <button class="b3-button b3-button--text bs-login-done">${t("shellLoginDone", "已登录，继续")}</button>
</div>`,
                width: dialogWidth + "px",
                height: dialogHeight + "px",
                destroyCallback: () => {
                    clearInterval(timer);
                    if (!settled) {
                        resolve(false);
                    }
                },
            });

            const host = dialog.element.querySelector(".bs-login-host");
            // 去掉标题栏、底部按钮和提示行占用的高度，剩下的都给 webview
            host.style.height = (dialogHeight - 140) + "px";
            const webview = buildWebview(url);
            if (typeof webview.executeJavaScript !== "function") {
                showMessage(t("shellDesktopOnly", "当前环境不支持 webview，块分享只能在桌面端使用"), 6000, "error");
                settled = true;
                dialog.destroy();
                resolve(false);
                return;
            }
            // 先挂 dom-ready 监听再插入，避免缓存命中时错过事件
            const ready = prepare ? waitDomReady(webview) : null;
            host.appendChild(webview);

            const finish = (ok) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearInterval(timer);
                if (ok) {
                    this._authCache.set(platform, true);
                }
                // 登录窗里的页面直接丢掉：cookie 在分区里，常驻 webview 会重新加载并复用
                webview.remove();
                dialog.destroy();
                resolve(ok);
            };

            dialog.element.querySelector(".b3-dialog__action .b3-button--cancel")
                .addEventListener("click", () => finish(false));
            dialog.element.querySelector(".bs-login-done").addEventListener("click", () => finish(true));

            if (!probe) {
                return;
            }
            let ticking = false;
            const startPolling = () => {
                if (settled) {
                    return;
                }
                timer = setInterval(async () => {
                    if (ticking || settled) {
                        return;
                    }
                    ticking = true;
                    try {
                        const ok = await evalAsync(webview, "return await (async function(){ " + probe + " })();", 8000);
                        if (ok) {
                            showMessage(t("shellLoginSuccess", "登录成功"), 2000);
                            finish(true);
                        }
                    } catch (error) {
                        // 页面还没稳，下一轮再试
                    } finally {
                        ticking = false;
                    }
                }, 2500);
            };
            if (ready) {
                ready.then(() => evalAsync(webview, prepare, 8000)).catch(() => {
                    // prepare 失败不阻塞登录，继续探测
                }).then(startPolling);
            } else {
                startPolling();
            }
        });
    }

    /**
     * 把当前登录态导出成可同步的凭据。
     *
     * 微博的 SUB 是 HttpOnly，page 里读不到，只能走 Electron 的 session API；
     * 即刻的 token 在 localStorage，webview 里直接读。
     */
    async exportCredentials(platform) {
        if (platform === "weibo") {
            const cookies = await readCookies("weibo.com");
            if (!cookies.length) {
                return null;
            }
            return {
                cookie: cookies.map((item) => item.name + "=" + item.value).join("; "),
            };
        }
        if (platform === "jike") {
            const webview = this._views.get("jike");
            if (!webview) {
                return null;
            }
            const data = await evalAsync(webview, `
                var deviceId = localStorage.getItem("JK_DEVICE_ID") || "";
                if (!deviceId) {
                    // 即刻偶尔换 key 名，扫一遍带 DEVICE 的键兜底
                    Object.keys(localStorage).forEach(function (key) {
                        if (deviceId || key.indexOf("DEVICE") < 0) {
                            return;
                        }
                        var value = localStorage.getItem(key) || "";
                        if (value.length > 8) {
                            deviceId = value;
                        }
                    });
                }
                return {
                    token: localStorage.getItem("JK_ACCESS_TOKEN") || "",
                    deviceId: deviceId
                };
            `, 10000);
            return data && data.token ? data : null;
        }
        return null;
    }

    /** 诊断输出：控制台执行 __blockShare.dump() 查看 */
    dump() {
        const rows = [];
        this._views.forEach((webview, platform) => {
            rows.push({
                platform,
                url: webview.getURL ? webview.getURL() : webview.getAttribute("src"),
                ready: !!webview.executeJavaScript,
            });
        });
        console.table(rows);
        return rows;
    }

    /** 插件卸载时清理常驻 webview 与缓存，避免重载后残留堆积 */
    dispose() {
        this._views.forEach((webview) => {
            try {
                const host = webview.parentElement;
                if (host) {
                    host.remove();
                } else {
                    webview.remove();
                }
            } catch (error) {
                // 忽略单个节点移除失败，继续清理其余
            }
        });
        this._views.clear();
        this._pending.clear();
        this._authCache.clear();
        document.querySelectorAll(".bs-shell-host").forEach((node) => node.remove());
    }
}

module.exports = new Shell();
module.exports.supported = supported;
    },
    "lib/ui.js": function (require, module, exports) {
/* global window, document */
/**
 * 块分享（Block Share）—— 分享面板
 *
 * 交互取向：一步到底，不放二次确认、不放结果弹窗。
 * 打开面板 → 选平台 → 改文案 → 发送；成功只给一条 toast，失败才把原因摊开。
 *
 * 全用思源原生控件：Dialog / b3-dialog__content / b3-dialog__action / b3-button /
 * b3-text-field，主题切换和深色模式自动跟随，不需要自己造样式体系。
 */

const {Dialog, showMessage} = require("siyuan");
const {t} = require("./i18n.js");
const collect = require("./collect.js");
const weibo = require("./weibo.js");
const jike = require("./jike.js");

const ADAPTERS = [weibo, jike];

/** 由 index.js 注入，负责把开关状态存进插件配置 */
let store = null;
const setStore = (impl) => {
    store = impl;
};

const escapeHTML = (text) => String(text == null ? "" : text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 按平台切换话题语法：微博是双向井号 #话题#，即刻是单向 #话题。
 * 只动「采集时收集到的那些话题名」，不碰用户在正文里自己敲的 #。
 *
 * 注意方向：微博 -> 即刻 用 split/join 精确匹配 #话题#；
 * 即刻 -> 微博 必须加负向断言 (?!#)，否则 #话题 会把 #话题# 再套一层变成 #话题##。
 */
const applyTagStyle = (text, tags, style) => (tags || []).reduce((acc, tag) => {
    const clean = String(tag || "").replace(/[#\n\r]/g, "").trim();
    if (!clean) {
        return acc;
    }
    if (style === "jike") {
        return acc.split("#" + clean + "#").join("#" + clean);
    }
    return acc.replace(new RegExp("#" + escapeRegExp(clean) + "(?!#)", "g"), "#" + clean + "#");
}, String(text || ""));

/** 把采集统计翻译成一句人话：区分「转成文字保留」与「未包含」 */
const describeStats = (stats) => {
    if (!stats) {
        return "";
    }
    /** 每类统计一整句，避免中英文拼接顺序不同 */
    const statText = (key, fallback) => t(key, fallback, {count: stats[key]});
    const simplified = [
        ["table", () => statText("statTable", "表格 {count} 处")],
        ["formula", () => statText("statFormula", "公式 {count} 处")],
        ["code", () => statText("statCode", "代码块 {count} 处")],
    ].filter(([key]) => stats[key] > 0).map(([, render]) => render());
    const dropped = [
        ["embed", () => statText("statEmbed", "嵌入/音视频 {count} 处")],
        ["remoteImage", () => statText("statRemoteImage", "外链图片 {count} 处")],
    ].filter(([key]) => stats[key] > 0).map(([, render]) => render());
    const parts = [];
    if (simplified.length) {
        parts.push(t("statSimplified", "已简化处理：") + simplified.join(t("statSeparator", "、")));
    }
    if (dropped.length) {
        parts.push(t("statNotIncluded", "未包含：") + dropped.join(t("statSeparator", "、")));
    }
    return parts.join(t("statJoin", "；"));
};

/**
 * 打开分享面板。
 *
 * @param payload 采集结果 {text, title, images, stats, docId}
 */
const openPanel = (payload) => {
    const state = {
        images: (payload.images || []).slice(),
        tags: (payload.tags || []).slice(),
        /** 当前面板里的话题语法：weibo -> #话题#，jike -> #话题 */
        style: "weibo",
        /** emoji 排版开关 */
        emoji: true,
        /** 双链是否转成平台话题标签 */
        refTags: false,
        /**
         * 用户是否手动改过文案。
         * 没改过：切平台 / 关 emoji 都整段重新渲染（所见即所得）。
         * 改过：只做话题语法替换，绝不用渲染结果覆盖用户的修改。
         */
        edited: false,
        targets: new Set(),
        /** 本轮已发布成功的平台：部分失败重试时跳过，避免重复发帖 */
        succeeded: new Set(),
        sending: false,
    };

    // 开关状态从插件配置恢复；从未存过才默认选中第一个平台
    const prefs = (store && store.read && store.read()) || {};
    const savedTargets = Array.isArray(prefs.targets) ? prefs.targets : null;
    state.targets = new Set(savedTargets || (ADAPTERS.length ? [ADAPTERS[0].id] : []));
    state.emoji = prefs.emoji !== false;
    state.refTags = prefs.refTags === true;

    const persist = () => {
        if (store && store.write) {
            store.write({
                targets: Array.from(state.targets),
                emoji: state.emoji,
                refTags: state.refTags,
            });
        }
    };

    const dialog = new Dialog({
        title: t("panelTitle", "发布动态"),
        content: `<div class="b3-dialog__content bs-panel">
    <div class="bs-targets fn__flex">
        ${ADAPTERS.map((adapter) => `<label class="bs-platform fn__flex">
            <span>${escapeHTML(adapter.name)}</span>
            <input class="b3-switch bs-platform__switch" type="checkbox" data-id="${adapter.id}">
            ${adapter.experimental ? '<span class="bs-badge">' + escapeHTML(t("experimental", "实验")) + "</span>" : ""}
        </label>`).join("")}
        <span class="fn__flex-1"></span>
        <label class="bs-platform fn__flex">
            <span class="ft__smaller ft__on-surface">${escapeHTML(t("refTags", "双链转标签"))}</span>
            <input class="b3-switch bs-reftags__switch" type="checkbox">
        </label>
        <label class="bs-platform fn__flex">
            <span class="ft__smaller ft__on-surface">emoji</span>
            <input class="b3-switch bs-emoji__switch" type="checkbox">
        </label>
    </div>
    <textarea class="b3-text-field fn__block bs-text" spellcheck="false"
        placeholder="${escapeHTML(t("placeholder", "说点什么…"))}" rows="8"></textarea>
    <div class="bs-meta fn__flex">
        <span class="bs-degraded ft__smaller">${escapeHTML(describeStats(payload.stats))}</span>
        <span class="fn__flex-1"></span>
        <span class="bs-counter ft__smaller ft__on-surface">0</span>
    </div>
    <div class="bs-images fn__flex"></div>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel">${escapeHTML(t("cancel", "取消"))}</button>
    <div class="fn__space"></div>
    <button class="b3-button b3-button--text bs-send">${escapeHTML(t("send", "发送"))}</button>
</div>`,
        width: Math.min(620, Math.max(320, (window.innerWidth || 800) - 32)) + "px",
        height: "auto",
        destroyCallback: () => {
            delete window.__blockSharePanel;
        },
    });

    const textarea = dialog.element.querySelector(".bs-text");
    const counter = dialog.element.querySelector(".bs-counter");
    const imagesBox = dialog.element.querySelector(".bs-images");
    const sendButton = dialog.element.querySelector(".bs-send");
    const emojiSwitch = dialog.element.querySelector(".bs-emoji__switch");
    const refTagsSwitch = dialog.element.querySelector(".bs-reftags__switch");
    const platformSwitches = Array.from(dialog.element.querySelectorAll(".bs-platform__switch"));

    /** 当前应该用哪套话题语法：只有即刻时用单向 #话题 */
    const styleOf = () => (state.targets.has("weibo") || !state.targets.has("jike") ? "weibo" : "jike");

    /** 未编辑过文案时，按当前平台 + emoji 开关整段重新渲染 */
    const rerender = () => {
        if (state.edited) {
            return;
        }
        state.style = styleOf();
        textarea.value = payload.render({
            platform: state.style,
            emoji: state.emoji,
            refTags: state.refTags,
            hasImage: state.images.length > 0,
        }).text;
    };

    rerender();

    const maxLength = () => {
        const picked = ADAPTERS.filter((adapter) => state.targets.has(adapter.id) && !state.succeeded.has(adapter.id));
        if (!picked.length) {
            return 0;
        }
        return picked.reduce((min, adapter) => Math.min(min, adapter.maxLength), Infinity);
    };

    const refresh = () => {
        const limit = maxLength();
        const length = textarea.value.length;
        counter.textContent = limit ? length + "/" + limit : String(length);
        counter.classList.toggle("bs-counter--over", !!limit && length > limit);
        platformSwitches.forEach((input) => {
            const id = input.dataset.id;
            input.checked = state.targets.has(id);
            input.disabled = state.succeeded.has(id);
        });
        emojiSwitch.checked = state.emoji;
        refTagsSwitch.checked = state.refTags;
        const pending = ADAPTERS.some((adapter) => state.targets.has(adapter.id) && !state.succeeded.has(adapter.id));
        const hasContent = !!textarea.value.trim() || state.images.length > 0;
        sendButton.disabled = state.sending || !pending || !hasContent;
        sendButton.textContent = state.sending ? t("sending", "发送中…") : t("send", "发送");
    };

    const renderImages = () => {
        imagesBox.innerHTML = state.images.map((image, index) => `<div class="bs-image" data-index="${index}">
    <img src="${escapeHTML(image.path)}" alt="">
    <span class="bs-image-remove" data-index="${index}">×</span>
</div>`).join("");
    };

    textarea.addEventListener("input", () => {
        // 一旦手改，就冻结渲染结果，后续切换只做话题语法替换
        state.edited = true;
        refresh();
    });

    emojiSwitch.addEventListener("change", () => {
        state.emoji = emojiSwitch.checked;
        persist();
        rerender();
        refresh();
    });

    refTagsSwitch.addEventListener("change", () => {
        state.refTags = refTagsSwitch.checked;
        persist();
        rerender();
        refresh();
    });

    platformSwitches.forEach((input) => {
        input.addEventListener("change", () => {
            const id = input.dataset.id;
            if (input.checked) {
                state.targets.add(id);
            } else {
                state.targets.delete(id);
            }
            const style = styleOf();
            if (state.edited) {
                if (style !== state.style) {
                    textarea.value = applyTagStyle(textarea.value, state.tags, style);
                    state.style = style;
                }
            } else {
                rerender();
            }
            persist();
            refresh();
        });
    });

    imagesBox.addEventListener("click", (event) => {
        const remove = event.target.closest(".bs-image-remove");
        if (!remove) {
            return;
        }
        state.images.splice(Number(remove.dataset.index), 1);
        renderImages();
        // 删图会影响「带图时链接是否降级」和发送按钮可用状态
        rerender();
        refresh();
    });

    dialog.element.querySelector(".b3-dialog__action .b3-button--cancel")
        .addEventListener("click", () => dialog.destroy());

    /** 逐个平台发送：登录态 → 传图 → 发布 */
    const send = async () => {
        if (state.sending) {
            return;
        }
        const text = textarea.value.trim();
        if (!text && !state.images.length) {
            showMessage(t("emptyContent", "内容为空"), 2000);
            return;
        }
        const picked = ADAPTERS.filter((adapter) => state.targets.has(adapter.id) && !state.succeeded.has(adapter.id));
        if (!picked.length) {
            showMessage(state.succeeded.size ? t("alreadySent", "已发布过，无需重复发送")
                : t("pickPlatform", "先选一个平台"), 2000);
            return;
        }
        const limit = maxLength();
        if (limit && text.length > limit) {
            showMessage(t("tooLong", "超出 {limit} 字，先精简一下", {limit}), 3000);
            return;
        }
        const imageLimit = Math.min.apply(null, picked.map((adapter) => adapter.maxImages || 9));
        if (state.images.length > imageLimit) {
            showMessage(t("tooManyImages", "最多支持 {limit} 张图片，只发送前 {limit} 张", {limit: imageLimit}), 4000);
        }

        state.sending = true;
        refresh();

        const failures = [];
        for (const adapter of picked) {
            /** 上传附图 + 发布；登录重试时要整体再来一次 */
            const run = async () => {
                const picIds = [];
                // 附图：桌面端走页内会话，移动端走内核转发
                if (adapter.supportsImage && state.images.length) {
                    const images = state.images.slice(0, adapter.maxImages || 9);
                    for (const image of images) {
                        const dataUrl = await collect.readAssetDataUrl(image.path);
                        const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
                        if (base64.length * 0.75 > 10 * 1024 * 1024) {
                            throw new Error(t("imageTooLarge", "图片超过 10MB：{name}", {name: image.name}));
                        }
                        picIds.push(await adapter.uploadImage(dataUrl));
                    }
                }
                // 微博用 picIds，即刻用 pictureKeys，同一个数组按平台各自取用
                return adapter.publish({text, picIds, pictureKeys: picIds, tags: state.tags});
            };

            try {
                // probeLogin === false 的平台（微博）跳过预检：站内没有可靠的登录信号，
                // 预检必然误判成未登录，导致每次发布前弹一下登录窗。
                if (adapter.probeLogin !== false && !(await adapter.isLoggedIn())) {
                    const ok = await adapter.login();
                    if (!ok) {
                        failures.push(t("platformNotLoggedIn", "{name}：未登录", {name: adapter.name}));
                        continue;
                    }
                }

                let result;
                try {
                    result = await run();
                } catch (error) {
                    if (!adapter.needsLogin || !adapter.needsLogin(error)) {
                        throw error;
                    }
                    const ok = await adapter.login();
                    if (!ok) {
                        throw error;
                    }
                    result = await run();
                }

                state.succeeded.add(adapter.id);
                console.log("[block-share] 已发布到", adapter.name, result.url, result.raw);
                showMessage(t("publishedTo", "已发布到 {name}", {name: adapter.name}), 3000);
            } catch (error) {
                const message = error && error.message ? error.message : String(error);
                console.error("[block-share] 发布失败", adapter.name, error);
                failures.push(t("platformFailed", "{name}：{message}", {name: adapter.name, message}));
            }
        }

        state.sending = false;
        refresh();

        if (failures.length) {
            const done = ADAPTERS.filter((adapter) => state.succeeded.has(adapter.id))
                .map((adapter) => adapter.name);
            const prefix = done.length
                ? t("publishedPrefix", "已发布：{names}\n", {names: done.join(t("statSeparator", "、"))})
                : "";
            showMessage(prefix + failures.join("\n"), 12000, "error");
            return;
        }
        dialog.destroy();
    };

    sendButton.addEventListener("click", () => {
        void send();
    });

    // Ctrl/⌘ + Enter 直接发，Esc 关闭走 Dialog 原生行为
    dialog.element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.stopPropagation();
            void send();
        }
    });

    renderImages();
    refresh();
    textarea.focus();
    window.__blockSharePanel = {dialog, state};

    return dialog;
};

module.exports = {openPanel, setStore, ADAPTERS};
    },
    "lib/weibo.js": function (require, module, exports) {
/* global window, document */
/**
 * 块分享（Block Share）—— 微博适配器
 *
 * 接口来源：参照 Wechatsync 的微博适配器（GPL-3.0，仅参考接口形态，未复制其代码）。
 *   · 图片直传 picupload.weibo.com，body 就是 Blob 原始二进制（不是 multipart）
 *   · 发动态走站内 /ajax/statuses/update，需要 XSRF-TOKEN cookie 对应的请求头
 *
 * 所有请求都在 weibo.com 页面上下文里发起：cookie 自动带、Origin/Referer 天然是
 * weibo.com（picupload 正是校验这个），也不会撞 CORS。
 */

const shell = require("./shell.js");
const creds = require("./creds.js");
const net = require("./net.js");
const multipart = require("./multipart.js");
const {t} = require("./i18n.js");

const SITE = "https://weibo.com";
const MAX_LENGTH = 2000;

/** 登录态自查：顶部导航出现昵称链接即视为已登录 */
const PROBE = `
    if (document.querySelector(".gn_name, .gn_topmenulist .gn_name")) {
        return true;
    }
    return false;
`;

const ensureReady = async () => {
    await shell.ensure("weibo", SITE);
};

/**
 * 微博不做发帖前的登录预检。
 *
 * 原因：SUB 是 HttpOnly，document.cookie 读不到；新版顶部导航也没有稳定的用户节点，
 * 任何站内预检都会把「已登录」误判成「未登录」，于是每次发布前都弹一下登录窗。
 * 改为「先发，失败再登录重试」，登录用户完全无感。
 */

const login = async () => {
    if (!shell.supported()) {
        throw new Error(t("weiboLoginUnsupported", "当前端无法登录微博（浏览器 / Docker 端没有 Electron 会话）：请先在桌面端登录一次，登录态会随思源同步过来"));
    }
    const ok = await shell.openLogin({
        platform: "weibo",
        url: SITE,
        probe: PROBE,
        title: t("weiboLoginTitle", "登录微博"),
    });
    if (ok) {
        await ensureReady();
        await syncCreds();
    }
    return ok;
};

/** 把登录态导出到插件配置，配置随思源同步到移动端 */
const syncCreds = async () => {
    if (!shell.supported()) {
        return;
    }
    try {
        const value = await shell.exportCredentials("weibo");
        if (value && value.cookie) {
            creds.set("weibo", value);
        }
    } catch (error) {
        console.warn("[block-share] 导出微博登录态失败", error);
    }
};

/**
 * 上传单张图片，返回微博 pic_id。
 *
 * 实测结论：pic_upload.php 认的是「原始二进制 body」而不是 multipart——
 * 传 multipart 会稳定返回 ret=-8（code A20001）；直接 POST 图片字节，
 * 带 file_source=4 和 _rid，就返回 A00006 和 pid。
 * 桌面端在页内把 dataUrl 变成 Blob 直接当 body；移动端把字节 base64 后经内核转发。
 */
const UPLOAD_URL = "https://picupload.weibo.com/interface/pic_upload.php" +
    "?app=miniblog&s=json&p=1&data=1&url=&markpos=1&logo=0&nick=&file_source=4&_rid=";

/** 微博的请求追踪 ID：43 位 base64url 风格随机串 */
const makeReqId = () => {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let result = Date.now().toString(36);
    while (result.length < 43) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result.slice(0, 43);
};

/**
 * 解析图片上传结果。
 *
 * 微博 picupload 的返回是嵌套的：
 *   {code: "A00006", data: {count: 1, data: "<base64>"}}
 * 真正的 pid 在 base64 解出来的 JSON 里：{"count":1,"pics":{"pic_1":{"pid":"..."}}}
 * 之前只看 json.data.pics，永远取不到 pid。
 */
const parsePicId = (result) => {
    if (result.status === 401 || result.status === 403) {
        throw new Error(t("weiboLoginExpired", "微博登录已失效（HTTP {status}），请重新登录", {status: result.status}));
    }
    if (result.status !== 200) {
        throw new Error(t("weiboUploadHttpFailed", "图片上传失败（HTTP {status}）：{detail}",
            {status: result.status, detail: String(result.text).slice(0, 160)}));
    }
    let json = null;
    try {
        json = JSON.parse(result.text);
    } catch (error) {
        throw new Error(t("weiboUploadUnparsable", "图片上传返回无法解析：{detail}",
            {detail: String(result.text).slice(0, 120)}));
    }
    let data = json.data || {};
    if (typeof data.data === "string" && data.data) {
        try {
            const inner = JSON.parse(atob(data.data));
            data = Object.assign({}, inner, {count: inner.count});
        } catch (error) {
            // base64 解不出来就按原结构继续尝试
        }
    }
    const pic = data.pics && data.pics.pic_1;
    if (!pic || !pic.pid) {
        const ret = pic && pic.ret != null ? "（ret=" + pic.ret + "）" : "";
        throw new Error(t("weiboUploadNoPid", "图片上传失败{ret}：{detail}",
            {ret, detail: JSON.stringify(json).slice(0, 200)}));
    }
    if (Number(data.count) < 0) {
        // count 为负时微博仍给了 pid，先照常用，失败会在发帖那一步暴露
        console.warn("[block-share] 微博图片上传 count=" + data.count + "，已取到 pid 继续", pic.pid);
    }
    return pic.pid;
};

/**
 * 上传单张图片，返回 {pid, type}。
 *
 * type 要一路带到发帖参数里：微博的 pic_id 是 JSON 数组，每项形如
 *   {type: "image/png", pid: "..."}
 * type 必须和图床里的真实格式一致，否则图挂不上去。
 */
const uploadImage = async (dataUrl) => {
    const uploadUrl = UPLOAD_URL + makeReqId();
    const mimeMatch = /^data:([^;,]+)/.exec(String(dataUrl || ""));
    const mime = (mimeMatch && mimeMatch[1]) || "image/jpeg";
    if (!shell.supported()) {
        const {bytes} = multipart.dataUrlToBytes(dataUrl);
        const saved = creds.get("weibo") || {};
        const result = await net.proxyBinary({
            url: uploadUrl,
            method: "POST",
            contentType: mime,
            headers: {
                Cookie: saved.cookie || "",
                Referer: SITE + "/",
                Origin: SITE,
            },
            bytes,
            timeout: 60000,
        });
        return {pid: parsePicId(result), type: mime};
    }

    const result = await shell.run("weibo", `
        var blob = await (await fetch(${JSON.stringify(dataUrl)})).blob();
        var res = await fetch(${JSON.stringify(uploadUrl)}, {
            method: "POST",
            credentials: "include",
            body: blob
        });
        var text = await res.text();
        return {status: res.status, text: text};
    `);
    return {pid: parsePicId(result), type: mime};
};

/**
 * 发帖用的 pic_id 字段：JSON 数组字符串，每项 {type, pid}。
 * 之前按重复的 pic_id 表单字段发送，微博直接忽略，导致「发布成功但没图」。
 */
const buildPicParam = (picIds) => (picIds || []).map((item) => {
    if (typeof item === "string") {
        return {type: "image/jpeg", pid: item};
    }
    return {type: item.type || "image/jpeg", pid: item.pid};
}).filter((item) => item.pid);

/**
 * 微博的返回判定：三选一命中即视为成功（详见下方注释）。
 *
 * @param hint 拼在「发布失败」后面的补充提示（如未取到 XSRF-TOKEN），无则空串
 */
const parseResult = (result, hint) => {
    if (result.status === 401 || result.status === 403) {
        creds.drop("weibo");
        throw new Error(t("weiboLoginExpired", "微博登录已失效（HTTP {status}），请重新登录", {status: result.status}));
    }
    let json = null;
    try {
        json = JSON.parse(result.text);
    } catch (error) {
        throw new Error(t("weiboPublishUnparsable", "发布返回无法解析（HTTP {status}）：{detail}",
            {status: result.status, detail: String(result.text).slice(0, 160)}));
    }
    const data = json.data || {};
    const id = data.id || data.idstr || "";
    const uid = data.uid || "";
    // 微博不同入口的成功标记不一致：有的给 code=100000，有的只回 msg「发布成功」并带 data.id。
    // 三选一命中即视为成功，避免把已经发出去的微博判成失败（重复发帖比误报更糟）。
    const ok = String(json.code) === "100000" || !!id || /成功/.test(String(json.msg || ""));
    if (!ok) {
        throw new Error(t("weiboPublishFailed", "发布失败{hint}：{detail}",
            {hint: hint || "", detail: String(result.text).slice(0, 200)}));
    }
    return {
        url: uid && id ? "https://weibo.com/" + uid + "/" + id : SITE,
        raw: result.text,
    };
};

/**
 * 无 webview 端（移动端 / 浏览器端 / Docker 端）的发布路径：
 * 用桌面端导出、随同步过来的 cookie，经内核转发直接打站内接口。
 */
const publishViaProxy = async ({text, picIds}) => {
    const saved = creds.get("weibo");
    if (!saved || !saved.cookie) {
        throw new Error(t("weiboNoCreds", "没有微博登录态：请先在桌面端登录微博，登录态会随思源同步过来（浏览器 / Docker 端同理）"));
    }
    const match = saved.cookie.match(/XSRF-TOKEN=([^;]*)/);
    const token = match ? decodeURIComponent(match[1]) : "";
    const params = new URLSearchParams();
    params.set("content", text);
    params.set("visible", "0");
    params.set("share_id", "");
    const pics = buildPicParam(picIds);
    if (pics.length) {
        params.set("pic_id", JSON.stringify(pics));
        params.set("need_transcode", "1");
    }

    /**
     * 内核转发的两种传参方式：
     *   · body  正常形态，参数放请求体；
     *   · query 兜底形态，参数拼到 URL 上。
     * 微博判断「内容不能为空」时说明表单体没被解析（转发层没把 body 送到位），
     * 这时把参数挪到 query 一样能发出去，避免整条链路卡死。
     */
    const post = (viaQuery) => net.proxy({
        url: SITE + "/ajax/statuses/update" + (viaQuery ? "?" + params.toString() : ""),
        method: "POST",
        contentType: "application/x-www-form-urlencoded; charset=UTF-8",
        headers: {
            Cookie: saved.cookie,
            "x-xsrf-token": token,
            Referer: SITE + "/",
            Origin: SITE,
            "X-Requested-With": "XMLHttpRequest",
            "accept": "application/json, text/plain, */*",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        },
        body: viaQuery ? "" : params.toString(),
    });

    let result = await post(false);
    if (/内容不能为空/.test(String(result.text || ""))) {
        result = await post(true);
    }
    try {
        return parseResult(result);
    } catch (error) {
        if (result.status === 401 || result.status === 403) {
            creds.drop("weibo");
        }
        throw error;
    }
};

/**
 * 发一条微博动态。
 *
 * @param text    正文
 * @param picIds  图片 pid 列表（顺序即附图顺序）
 * @returns {{url: string, raw: string}}
 */
const publish = async ({text, picIds}) => {
    if (!shell.supported()) {
        return publishViaProxy({text, picIds});
    }
    await ensureReady();
    const pics = buildPicParam(picIds);

    const result = await shell.run("weibo", `
        var m = document.cookie.match(/(?:^|;\\s*)XSRF-TOKEN=([^;]*)/);
        var token = m ? decodeURIComponent(m[1]) : "";
        var body = new URLSearchParams();
        body.set("content", ${JSON.stringify(text)});
        body.set("visible", "0");
        body.set("share_id", "");
        var pics = ${JSON.stringify(pics)};
        if (pics.length) {
            body.set("pic_id", JSON.stringify(pics));
            body.set("need_transcode", "1");
        }
        var res = await fetch("/ajax/statuses/update", {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "accept": "application/json, text/plain, */*",
                "x-xsrf-token": token
            },
            body: body.toString()
        });
        var raw = await res.text();
        return {status: res.status, raw: raw, tokenFound: !!token};
    `);

    const hint = result.tokenFound ? "" : t("weiboTokenMissingHint", "（未取到 XSRF-TOKEN，请确认已登录）");
    const parsed = parseResult({status: result.status, text: result.raw}, hint);
    // 发布成功顺手刷新一次凭据，保证移动端拿到的是最新 cookie
    await syncCreds();
    return parsed;
};

/** 判断错误是否属于「没登录 / 登录失效」，命中则先登录再重试一次 */
const needsLogin = (error) => {
    const message = String((error && error.message) || error);
    // 中英两套文案都要认：词条缺英文时会回退中文，装了英文则走后半段
    return /未登录|请先登录|登录已|XSRF|无法解析|log ?in|logged in|login expired|cannot be parsed/i.test(message);
};

module.exports = {
    id: "weibo",
    /** 面板上展示的平台名，取词条以便跟随界面语言 */
    get name() {
        return t("weiboName", "微博");
    },
    maxLength: MAX_LENGTH,
    maxImages: 9,
    experimental: false,
    supportsImage: true,
    /** 跳过发帖前的登录预检，见上方注释 */
    probeLogin: false,
    needsLogin,
    login,
    uploadImage,
    publish,
};
    },
};
/* </bundled-modules> */

/** 加载内联模块（CommonJS 语义，require("siyuan") 交回宿主） */
const loadPluginModule = (relativePath) => {
    const cached = moduleCache.get(relativePath);
    if (cached) {
        return cached.exports;
    }
    const factory = BUNDLED_MODULES[relativePath];
    if (!factory) {
        throw new Error(`模块未打包: ${relativePath}`);
    }
    const module = {exports: {}};
    moduleCache.set(relativePath, module);
    const localRequire = (request) => {
        if (request === "siyuan" || !request.startsWith(".")) {
            return require(request);
        }
        return loadPluginModule(resolveModulePath(relativePath, request));
    };
    factory(localRequire, module, module.exports);
    return module.exports;
};

/** 配置存档的 schema 版本，改结构时在此加迁移分支 */
const PREFS_SCHEMA = 1;

module.exports = class BlockSharePlugin extends Plugin {
    async onload() {
        // 面板的开关状态（平台选择 / emoji）落盘，下次打开沿用
        let saved = null;
        try {
            saved = await this.loadData("prefs");
        } catch (error) {
            // 读取失败不等于「没有配置」：标记住，写盘前先补读，避免把磁盘上的真实配置覆盖掉
            this._prefsReadFailed = true;
            console.warn("[block-share] 读取配置失败", error);
        }
        this._prefs = (saved && typeof saved === "object") ? saved : {};
        if (!this._prefsReadFailed && this._prefs.schema !== PREFS_SCHEMA) {
            // 旧存档没有 schema：字段本身向后兼容，补写版本号即可（幂等）
            this._prefs.schema = PREFS_SCHEMA;
            void this.saveData("prefs", this._prefs);
        }
        // 面板开关状态与登录态凭据都落在这个配置里，凭据随思源同步到其他端
        const store = {
            read: () => this._prefs || {},
            write: (patch) => this.savePrefs(patch),
        };
        loadPluginModule("lib/ui.js").setStore(store);
        loadPluginModule("lib/i18n.js").setI18n(this.i18n);
        loadPluginModule("lib/creds.js").setStore(store);

        this._blockIconHandler = (event) => this.onBlockIcon(event);
        this.eventBus.on("click-blockicon", this._blockIconHandler);

        // 面包屑右侧的文档按钮，等价于「文档块」入口
        this._titleIconHandler = (event) => this.onTitleIcon(event);
        this.eventBus.on("click-editortitleicon", this._titleIconHandler);

        this.initSetting();

        // 诊断入口（不含凭据）：控制台执行 __blockShare.dump()
        window.__blockShare = {
            dump: () => loadPluginModule("lib/shell.js").dump(),
            collect: (ids) => loadPluginModule("lib/collect.js").collect(ids),
            webview: () => loadPluginModule("lib/shell.js").supported(),
            sync: async () => {
                const result = {};
                for (const platform of ["weibo", "jike"]) {
                    result[platform] = (await this.syncCreds(platform)) ? "已导出" : "未取到登录态";
                }
                return result;
            },
        };
    }

    onunload() {
        if (this._blockIconHandler) {
            this.eventBus.off("click-blockicon", this._blockIconHandler);
            this._blockIconHandler = null;
        }
        if (this._titleIconHandler) {
            this.eventBus.off("click-editortitleicon", this._titleIconHandler);
            this._titleIconHandler = null;
        }
        // 清掉常驻隐藏 webview，避免插件重载后残留堆积
        try {
            loadPluginModule("lib/shell.js").dispose();
        } catch (error) {
            console.warn("[block-share] 清理 webview 失败", error);
        }
        delete window.__blockShare;
    }

    /** 取文案：缺词条时回退内置中文，避免出现空白 */
    text(key, fallback, values) {
        const template = (this.i18n && this.i18n[key]) || fallback;
        return String(template).replace(/\{(\w+)\}/g, (match, name) =>
            (values && values[name] != null ? values[name] : match));
    }

    /** 落盘：上次读取失败过就先补读再合并，避免用空配置覆盖磁盘上的真实数据 */
    savePrefs(patch) {
        const apply = (base) => {
            this._prefs = Object.assign({}, base, patch, {schema: PREFS_SCHEMA});
            void this.saveData("prefs", this._prefs);
        };
        if (!this._prefsReadFailed) {
            apply(this._prefs || {});
            return;
        }
        this.loadData("prefs").then((saved) => {
            this._prefsReadFailed = false;
            apply((saved && typeof saved === "object") ? saved : {});
        }).catch((error) => {
            console.warn("[block-share] 配置仍未读到，暂缓写入以免覆盖", error);
        });
    }

    /** 把桌面端当前登录态导出到插件配置（配置随思源同步到移动端） */
    async syncCreds(platform) {
        try {
            const shell = loadPluginModule("lib/shell.js");
            const creds = loadPluginModule("lib/creds.js");
            const value = await shell.exportCredentials(platform);
            if (value) {
                creds.set(platform, value);
                return true;
            }
        } catch (error) {
            console.warn("[block-share] 同步登录态失败", platform, error);
        }
        return false;
    }

    /** 原生设置面板：登录状态 / 登录 / 同步登录态 / 清除凭据 */
    initSetting() {
        try {
            this.setting = new Setting({
                confirmCallback: () => {},
            });
        } catch (error) {
            console.warn("[block-share] 创建设置面板失败", error);
            return;
        }
        const platforms = [
            {id: "weibo", name: this.text("weiboName", "微博"), module: "lib/weibo.js"},
            {id: "jike", name: this.text("jikeName", "即刻"), module: "lib/jike.js"},
        ];
        platforms.forEach((platform) => {
            this.setting.addItem({
                title: this.text("loginStatus", "{name}登录状态", {name: platform.name}),
                description: this.text("loginStatusDesc",
                    "登录态保存在插件配置里，会随思源同步到移动端；这里可以手动登录、重新同步或清除本地凭据。"),
                createActionElement: () => this.createCredsAction(platform),
            });
        });
    }

    createCredsAction({id, name, module}) {
        // 纵向排布：状态一行在上，按钮一行在下，避免窄列里文字被挤成竖排
        const wrap = document.createElement("div");
        wrap.className = "fn__flex fn__flex-column";
        wrap.style.alignItems = "flex-end";
        wrap.style.gap = "6px";

        const status = document.createElement("span");
        status.className = "ft__smaller ft__on-surface";
        status.style.whiteSpace = "nowrap";

        const pad = (value) => String(value).padStart(2, "0");
        const formatAt = (ms) => {
            const date = new Date(ms);
            if (Number.isNaN(date.getTime())) {
                return "";
            }
            return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
                " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
        };

        const update = () => {
            const creds = loadPluginModule("lib/creds.js");
            const value = creds.get(id);
            if (value) {
                const at = value.at ? formatAt(value.at) : "";
                status.textContent = this.text("credSaved", "已保存登录态") +
                    (at ? this.text("credSavedAt", "（{at}）", {at}) : "");
            } else {
                status.textContent = this.text("credMissing", "未保存登录态");
            }
        };
        update();

        const makeButton = (text, handler) => {
            const button = document.createElement("button");
            button.className = "b3-button b3-button--outline";
            button.textContent = text;
            button.style.whiteSpace = "nowrap";
            button.addEventListener("click", () => {
                void handler();
            });
            return button;
        };

        const loginButton = makeButton(this.text("login", "登录"), async () => {
            const shell = loadPluginModule("lib/shell.js");
            if (!shell.supported()) {
                showMessage(this.text("loginUnsupported",
                    "当前端无法登录（浏览器 / Docker 端没有 Electron 会话），请在桌面端登录一次，登录态会随配置同步过来"), 5000);
                return;
            }
            try {
                const adapter = loadPluginModule(module);
                const ok = await adapter.login();
                if (ok) {
                    showMessage(this.text("loginSuccess", "{name}登录成功", {name}), 3000);
                }
            } catch (error) {
                showMessage(String((error && error.message) || error), 6000, "error");
            }
            update();
        });

        const syncButton = makeButton(this.text("syncCred", "同步登录态"), async () => {
            const shell = loadPluginModule("lib/shell.js");
            if (!shell.supported()) {
                showMessage(this.text("syncUnsupported",
                    "只有桌面端能读取并导出登录态，当前端请使用已同步过来的登录态"), 3000);
                return;
            }
            try {
                const ok = await this.syncCreds(id);
                showMessage(ok
                    ? this.text("syncSuccess", "{name}登录态已同步", {name})
                    : this.text("syncMissing", "未读到{name}登录态，请先登录", {name}), 3000);
            } catch (error) {
                showMessage(this.text("syncFailed", "同步失败：") +
                    String((error && error.message) || error), 4000, "error");
            }
            update();
        });

        const clearButton = makeButton(this.text("clearCred", "清除凭据"), () => {
            loadPluginModule("lib/creds.js").drop(id);
            update();
            showMessage(this.text("cleared", "已清除{name}本地凭据", {name}), 3000);
        });

        const buttons = document.createElement("div");
        buttons.className = "fn__flex fn__flex-center";
        buttons.style.gap = "6px";
        buttons.appendChild(loginButton);
        buttons.appendChild(syncButton);
        buttons.appendChild(clearButton);

        wrap.appendChild(status);
        wrap.appendChild(buttons);
        return wrap;
    }

    /** 块标菜单：块元素直接带 DOM，多选也能拿到祖先关系 */
    onBlockIcon(event) {
        const detail = event && event.detail ? event.detail : event;
        if (!detail || !detail.menu) {
            return;
        }
        const blockElements = detail.blockElements || [];
        if (!blockElements.length) {
            return;
        }
        detail.menu.addItem({
            icon: "iconUpload",
            label: this.text("publishBlock", "发布动态…"),
            click: () => {
                void this.openShare(blockElements);
            },
        });
    }

    /** 文档标题图标菜单：只有文档 ID，没有块 DOM */
    onTitleIcon(event) {
        const detail = event && event.detail ? event.detail : event;
        if (!detail || !detail.menu) {
            return;
        }
        detail.menu.addItem({
            icon: "iconUpload",
            label: this.text("publishDoc", "发布整篇…"),
            click: () => {
                const protyle = detail.protyle || this.getActiveProtyle();
                const rootId = protyle && protyle.block && protyle.block.rootID;
                if (!rootId) {
                    showMessage(this.text("noOpenDoc", "没有打开的文档"), 3000);
                    return;
                }
                void this.openShare([rootId]);
            },
        });
    }

    getActiveProtyle() {
        if (!window.siyuan || !window.siyuan.layout) {
            return null;
        }
        const protyles = [];
        const seen = new WeakSet();
        const visit = (node, depth) => {
            if (!node || typeof node !== "object" || depth > 20 || seen.has(node)) {
                return;
            }
            seen.add(node);
            const protyle = node.protyle || (node.editor && node.editor.protyle);
            if (protyle && protyle.wysiwyg && protyle.wysiwyg.element) {
                protyles.push(protyle);
            }
            ["children", "model", "editor", "protyle", "dock", "layout", "content", "split", "tab"]
                .forEach((key) => {
                    const value = node[key];
                    if (Array.isArray(value)) {
                        value.forEach((child) => visit(child, depth + 1));
                    } else if (value && typeof value === "object") {
                        visit(value, depth + 1);
                    }
                });
        };
        visit(window.siyuan.layout, 0);
        const active = document.activeElement;
        return protyles.find((protyle) =>
            protyle.element && active && protyle.element.contains(active)) || protyles[0] || null;
    }

    async openShare(inputs) {
        try {
            const collect = loadPluginModule("lib/collect.js");
            const ui = loadPluginModule("lib/ui.js");
            const payload = await collect.collect(inputs);
            const preview = payload.render({platform: "weibo", emoji: true});
            if (!preview.text && !payload.images.length) {
                showMessage(this.text("emptyBlock", "这个块没有可发布的内容"), 3000);
                return;
            }
            ui.openPanel(payload);
        } catch (error) {
            const message = error && error.message ? error.message : String(error);
            console.error("[block-share] 采集失败", error);
            showMessage(this.text("collectFailed", "采集失败：") + message, 6000, "error");
        }
    }
};
