// ==UserScript==
// @name               Miss Player | 影院模式 (单手播放器)
// @name:en            Miss Player | Theater Mode (One-handed Player)
// @name:zh-CN         Miss Player | 影院模式 (单手播放器)
// @name:zh-TW         Miss Player | 影院模式 (單手播放器)
// @name:ja            Miss Player | シアターモード (片手プレーヤー)
// @name:vi            Miss Player | Chế Độ Rạp Hát (Trình Phát Một Tay)
// @namespace          loadingi.local
// @version            5.7.126-beta.007
// @author             Chris_C
// @description        MissAV去广告|单手模式|MissAV自动展开详情|MissAV自动高画质|MissAV重定向支持|MissAV自动登录|定制播放器|多语言支持 支持 jable po*nhub 等通用
// @description:en     MissAV ad-free|one-handed mode|MissAV auto-expand details|MissAV auto high quality|MissAV redirect support|MissAV auto login|custom player|multilingual support for jable po*nhub etc.
// @description:zh-CN  MissAV去广告|单手模式|MissAV自动展开详情|MissAV自动高画质|MissAV重定向支持|MissAV自动登录|定制播放器|多语言支持 支持 jable po*nhub 等通用
// @description:zh-TW  MissAV去廣告|單手模式|MissAV自動展開詳情|MissAV自動高畫質|MissAV重定向支持|MissAV自動登錄|定制播放器|多語言支持 支持 jable po*nhub 等通用
// @description:ja     MissAV広告ブロック|片手モード|MissAV自動詳細表示|MissAV自動高画質|MissAVリダイレクト対応|MissAV自動ログイン|カスタムプレーヤー|jable po*nhubなどに対応した多语言サポート
// @description:vi     MissAV không quảng cáo|chế độ một tay|MissAV tự động mở rộng chi tiết|MissAV tự động chất lượng cao|Hỗ trợ chuyển hướng MissAV|MissAV tự động đăng nhập|trình phát tùy chỉnh|hỗ trợ đa ngôn ngữ cho jable po*nhub v.v.
// @license            MIT
// @icon               https://missav.ws/img/favicon.ico
// @downloadURL        https://raw.githubusercontent.com/Chris-C1108/Miss_Player/dev/dist/miss_player.user.js
// @updateURL          https://raw.githubusercontent.com/Chris-C1108/Miss_Player/dev/dist/miss_player.meta.js
// @include            *
// @include            http://*/*
// @include            https://*/*
// @include            http://*:*/*
// @include            https://*:*/*
// @match              *://*.missav.ws/*
// @match              *://missav.ws/*
// @match              *://*.missav.ai/*
// @match              *://missav.ai/*
// @match              *://*.jable.tv/*
// @match              *://jable.tv/*
// @match              *://*/*
// @connect            *
// @connect            jable.tv
// @connect            www.jable.tv
// @connect            fs1.app
// @connect            www.fs1.app
// @connect            javdb.com
// @connect            www.javdb.com
// @connect            jdforrepam.com
// @connect            javbus.com
// @connect            www.javbus.com
// @connect            fc2hub.com
// @connect            www.javlibrary.com
// @connect            javlib.com
// @connect            www.javlib.com
// @connect            c97k.com
// @connect            www.c97k.com
// @connect            fourhoi.com
// @connect            123av.com
// @connect            www.123av.com
// @connect            javverse.com
// @connect            www.javverse.com
// @connect            api-shoulei-ssl.xunlei.com
// @connect            subtitle.v.geilijiasu.com
// @connect            subtitlecat.com
// @connect            www.subtitlecat.com
// @connect            sleazyfork.org
// @connect            greasyfork.org
// @connect            update.sleazyfork.org
// @connect            raw.githubusercontent.com
// @connect            github.com
// @connect            api.github.com
// @connect            cdn.jsdelivr.net
// @connect            fastly.jsdelivr.net
// @grant              GM.openInTab
// @grant              GM.setClipboard
// @grant              GM.xmlHttpRequest
// @grant              GM_addStyle
// @grant              GM_addValueChangeListener
// @grant              GM_deleteValue
// @grant              GM_getValue
// @grant              GM_info
// @grant              GM_listValues
// @grant              GM_notification
// @grant              GM_openInTab
// @grant              GM_removeValueChangeListener
// @grant              GM_setClipboard
// @grant              GM_setValue
// @grant              GM_xmlhttpRequest
// @grant              unsafeWindow
// @inject-into        auto
// @run-at             document-start
// @require              http://localhost:5173/miss_player.user.js
// ==/UserScript==

// 桥接 Tampermonkey 沙箱特权 API 给本地动态加载的开发脚本
(function() {
  const gmApis = {
    GM_xmlhttpRequest: typeof GM_xmlhttpRequest !== 'undefined' ? GM_xmlhttpRequest : undefined,
    GM: typeof GM !== 'undefined' ? GM : undefined,
    GM_getValue: typeof GM_getValue !== 'undefined' ? GM_getValue : undefined,
    GM_setValue: typeof GM_setValue !== 'undefined' ? GM_setValue : undefined,
    GM_deleteValue: typeof GM_deleteValue !== 'undefined' ? GM_deleteValue : undefined,
    GM_listValues: typeof GM_listValues !== 'undefined' ? GM_listValues : undefined,
    GM_addValueChangeListener: typeof GM_addValueChangeListener !== 'undefined' ? GM_addValueChangeListener : undefined,
    GM_removeValueChangeListener: typeof GM_removeValueChangeListener !== 'undefined' ? GM_removeValueChangeListener : undefined,
    GM_setClipboard: typeof GM_setClipboard !== 'undefined' ? GM_setClipboard : undefined,
    GM_notification: typeof GM_notification !== 'undefined' ? GM_notification : undefined,
    GM_openInTab: typeof GM_openInTab !== 'undefined' ? GM_openInTab : undefined,
    GM_addStyle: typeof GM_addStyle !== 'undefined' ? GM_addStyle : undefined
  };
  for (const [k, v] of Object.entries(gmApis)) {
    if (v !== undefined) {
      try { window[k] = v; } catch (_) {}
      try { globalThis[k] = v; } catch (_) {}
    }
  }
})();
