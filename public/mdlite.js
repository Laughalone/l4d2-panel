'use strict';

(function initMdLite(root) {
  function stripInline(str) {
    return String(str || '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .trim();
  }

  function parse(text) {
    if (typeof text !== 'string' || !text) return [];
    const tokens = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const h3 = /^###+\s+(.+)$/.exec(trimmed);
      if (h3) {
        const cleaned = stripInline(h3[1]);
        if (cleaned) tokens.push({ type: 'h3', text: cleaned });
        continue;
      }
      const h2 = /^##?\s+(.+)$/.exec(trimmed);
      if (h2) {
        const cleaned = stripInline(h2[1]);
        if (cleaned) tokens.push({ type: 'h2', text: cleaned });
        continue;
      }
      const li = /^\s*[-*•]\s+(.+)$/.exec(rawLine);
      if (li) {
        const cleaned = stripInline(li[1]);
        if (cleaned) tokens.push({ type: 'li', text: cleaned });
        continue;
      }
      const cleaned = stripInline(trimmed);
      if (cleaned) tokens.push({ type: 'p', text: cleaned });
    }
    return tokens;
  }

  function render(text, doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d) throw new Error('Document is required for MdLite.render');
    const frag = d.createDocumentFragment();
    const tokens = parse(text);
    let currentList = null;

    function flushList() {
      if (currentList) {
        frag.appendChild(currentList);
        currentList = null;
      }
    }

    for (const tok of tokens) {
      if (tok.type === 'li') {
        if (!currentList) {
          currentList = d.createElement('ul');
          currentList.className = 'mdlite-list';
        }
        const item = d.createElement('li');
        item.textContent = tok.text;
        currentList.appendChild(item);
        continue;
      }
      flushList();
      if (tok.type === 'h2') {
        const heading = d.createElement('h4');
        heading.className = 'mdlite-h2';
        heading.textContent = tok.text;
        frag.appendChild(heading);
      } else if (tok.type === 'h3') {
        const wrap = d.createElement('div');
        wrap.className = 'mdlite-h3';
        const strong = d.createElement('strong');
        strong.textContent = tok.text;
        wrap.appendChild(strong);
        frag.appendChild(wrap);
      } else {
        const para = d.createElement('p');
        para.className = 'mdlite-p';
        para.textContent = tok.text;
        frag.appendChild(para);
      }
    }
    flushList();
    return frag;
  }

  const api = { parse, render };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.MdLite = api;
  }
}(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null)));
