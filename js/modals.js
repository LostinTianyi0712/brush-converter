/* BrushConv notice & footer modals (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';

  const NOTICE_KEY = 'brushconv_notice_20261022_seen';

  function noticeHtml() {
    return '<h2>公告</h2>' +
      '<div class="modal-body">本工具<b>免费发布</b>，获取地址：<br>' +
      '<a href="https://xhslink.cn/o/3oISiVWckx3" target="_blank" rel="noopener">小红书发布页</a>　' +
      '<a data-quark-download href="https://pan.quark.cn/s/e9e0ef86c883" target="_blank" rel="noopener">夸克网盘下载</a><br>' +
      'GitHub：<a href="https://github.com/LostinTianyi0712" target="_blank" rel="noopener">LostinTianyi0712</a><br>' +
      'QQ：<b>941034827</b><br>' +
      '如付费获取，请联系商家退款。</div>' +
      '<div class="modal-thanks">特别感谢：<a href="https://github.com/tohsakarat/Brush-Converter" target="_blank" rel="noopener">tohsakarat / Brush-Converter</a>（提供了 PS6 文件格式规范与 ABR 参数解析参考，本项目仅参考其公开规范与思路，未使用其代码）</div>' +
      '<div class="modal-note">此公告仅在第一次打开时显示，之后可在页面底部点「公告」再次查看。</div>' +
      '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>';
  }

  function showNoticeModal(deps) {
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    const storage = (deps && deps.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!doc) return;
    const old = doc.querySelector('.modal-backdrop');
    if (old) old.remove();
    const back = doc.createElement('div');
    back.className = 'modal-backdrop';
    const card = doc.createElement('div');
    card.className = 'modal-card';
    card.innerHTML = noticeHtml();
    const quark = root.BCApp?.updateUi?.PAN_URLS?.quark;
    if (quark) card.querySelector('[data-quark-download]').href = quark;
    back.appendChild(card);
    doc.body.appendChild(back);
    back.addEventListener('click', function (e) {
      if (e.target === back || (e.target && e.target.hasAttribute('data-close'))) {
        try { if (storage) storage.setItem(NOTICE_KEY, '1'); } catch (err) { /* ignore */ }
        back.remove();
      }
    });
  }

  function initNotice(deps) {
    const win = (deps && deps.window) || (typeof window !== 'undefined' ? window : null);
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    const storage = (deps && deps.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
    // notice.js 已在页面加载早期处理过弹窗与页脚入口，避免重复
    if (win && win.__brushNotice) return;
    if (!doc) return;
    let seen = '';
    try { seen = (storage && storage.getItem(NOTICE_KEY)) || ''; } catch (e) { seen = ''; }
    if (!seen) showNoticeModal(deps);
    const footer = doc.querySelector('.footer-tools');
    if (footer && !doc.getElementById('showNotice')) {
      const a = doc.createElement('button');
      a.id = 'showNotice';
      a.type = 'button';
      a.className = 'btn ghost';
      a.textContent = '公告';
      a.addEventListener('click', function () { showNoticeModal(deps); });
      footer.insertBefore(a, footer.querySelector('#ver'));
    }
  }

  function openSimpleModal(html, deps) {
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc) return;
    const old = doc.querySelector('.modal-backdrop');
    if (old) old.remove();
    const back = doc.createElement('div');
    back.className = 'modal-backdrop';
    const card = doc.createElement('div');
    card.className = 'modal-card';
    card.innerHTML = html;
    back.appendChild(card);
    doc.body.appendChild(back);
    back.addEventListener('click', function (e) {
      if (e.target === back || (e.target && e.target.hasAttribute('data-close'))) back.remove();
    });
  }

  /* 底部「名词解释」与「赞赏码」弹窗（与公告并列，点开查看） */
  function initFooterModals(deps) {
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc) return;
    const gBtn = doc.getElementById('btnGlossary');
    if (gBtn) {
      gBtn.addEventListener('click', function () {
        openSimpleModal(
          '<h2>名词解释</h2>' +
          '<dl class="glossary-modal-list">' +
            '<div><dt>笔尖</dt><dd>笔印的形状，最大边长限制的是图片分辨率而不是线宽。</dd></div>' +
            '<div><dt>纹理</dt><dd>笔迹里的颗粒或纸纹。同一笔尖换种纹理，质感也会变。</dd></div>' +
            '<div><dt>间距</dt><dd>连续两个笔印相隔多远。调小更连贯，调大更像印章。</dd></div>' +
            '<div><dt>压感</dt><dd>用力轻重对粗细、浓淡等参数的影响。</dd></div>' +
            '<div><dt>流量</dt><dd>每次笔印带出的墨量。调低后，多次重叠才会变浓。</dd></div>' +
            '<div><dt>不透明度</dt><dd>笔迹遮住底色的程度。数值越低，底色越明显。</dd></div>' +
            '<div><dt>原生双笔</dt><dd>主笔和副笔分别保留，由目标软件一起绘制。</dd></div>' +
            '<div><dt>兼容合成</dt><dd>把两层笔尖合成一个，不能再分别调整主副笔。</dd></div>' +
            '<div><dt>烘焙</dt><dd>需要时把效果固定在笔尖图里，相应参数不能再单独调。</dd></div>' +
          '</dl>' +
          '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>',
          deps
        );
      });
    }
    const rBtn = doc.getElementById('btnReward');
    if (rBtn) {
      rBtn.addEventListener('click', function () {
        openSimpleModal(
          '<h2>赞赏作者</h2>' +
          '<div class="reward-modal-box">' +
            '<img src="reward.jpg" alt="微信赞赏码">' +
            '<p>本工具永久免费开源。如果帮到了你，欢迎微信扫码随缘赞赏支持作者继续维护（完全自愿）。</p>' +
          '</div>' +
          '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>',
          deps
        );
      });
    }
  }

  const api = { NOTICE_KEY, noticeHtml, showNoticeModal, initNotice, openSimpleModal, initFooterModals };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { modals: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
